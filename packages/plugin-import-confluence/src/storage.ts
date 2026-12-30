/**
 * The storage format of one page as a tree. The input is untrusted: nothing external is read, DTDs, processing
 * instructions and unknown entities are refused, and the node and depth limits are checked before a node is kept.
 */
import { IMPORT_LIMITS, ImportBundleError, type ImportLimits, ImportSourceFailureError } from '@crowi/import-contract';
import { SaxesParser } from 'saxes';

import { STORAGE_ENTITIES } from './entities';
import { STORAGE_MAX_NODES } from './limits';

export const XHTML_NS = 'http://www.w3.org/1999/xhtml';
export const AC_NS = 'http://atlassian.com/content';
export const RI_NS = 'http://atlassian.com/resource/identifier';
export const AT_NS = 'http://atlassian.com/template';

export interface XmlAttribute {
  /** `ac:name`, `ri:filename`, `style`; the prefix follows the namespace. `unknown:…` for another namespace. */
  name: string;
  value: string;
}

export interface XmlElement {
  type: 'element';
  /** `p`, `ac:link`, `ri:page`; `unknown` for another namespace. */
  name: string;
  attributes: readonly XmlAttribute[];
  children: XmlNode[];
}

export interface XmlText {
  type: 'text';
  value: string;
  cdata: boolean;
}

export type XmlNode = XmlElement | XmlText;

/** A parsed storage document. Its content is not part of the public API. */
export class StorageTree {
  readonly #root: XmlElement;

  constructor(root: XmlElement) {
    this.#root = root;
  }

  static rootOf(tree: StorageTree): XmlElement {
    return tree.#root;
  }
}

const ROOT = 'crowi-storage-root';
// A Map, because a namespace URI of the input may be the name of an object property.
const PREFIXES = new Map([
  [XHTML_NS, ''],
  [AC_NS, 'ac:'],
  [RI_NS, 'ri:'],
  [AT_NS, 'at:'],
  ['http://www.w3.org/XML/1998/namespace', 'xml:'],
]);
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const overLimit = () => new ImportSourceFailureError('import.source.result_limit');
const invalid = () => new ImportSourceFailureError('import.source.invalid_encoding');

export function parseStorage(storage: string, limits: ImportLimits): StorageTree {
  if (Buffer.byteLength(storage, 'utf8') > limits.bodyBytes) throw overLimit();
  if (LONE_SURROGATE.test(storage)) throw invalid();

  const parser = new SaxesParser({ xmlns: true });
  Object.assign(parser.ENTITIES, STORAGE_ENTITIES);
  const stack: XmlElement[] = [];
  let root: XmlElement | null = null;
  let nodes = 0;

  /** Accounts for one node at `depth`, before it is kept. */
  const account = (depth: number): void => {
    nodes += 1;
    if (nodes > STORAGE_MAX_NODES || depth > limits.jsonDepth) throw overLimit();
  };
  const refuse = (): never => {
    throw invalid();
  };
  const text = (value: string, cdata: boolean): void => {
    const parent = stack[stack.length - 1];
    if (!parent) return;
    account(stack.length + 1);
    parent.children.push({ type: 'text', value, cdata });
  };

  parser.on('doctype', refuse);
  parser.on('processinginstruction', refuse);
  parser.on('comment', () => account(stack.length + 1));
  parser.on('opentagstart', () => account(stack.length + 1));
  parser.on('attribute', () => account(stack.length + 2));
  parser.on('text', (value) => text(value, false));
  parser.on('cdata', (value) => text(value, true));
  parser.on('opentag', (tag) => {
    const parent = stack[stack.length - 1] ?? null;
    const attributes: XmlAttribute[] = [];
    for (const attribute of Object.values(tag.attributes)) {
      if (attribute.prefix === 'xmlns' || attribute.name === 'xmlns') continue;
      const prefix = attribute.uri === '' ? '' : PREFIXES.get(attribute.uri);
      attributes.push({ name: prefix === undefined ? `unknown:${attribute.local}` : `${prefix}${attribute.local}`, value: attribute.value });
    }
    const prefix = PREFIXES.get(tag.uri);
    const element: XmlElement = {
      type: 'element',
      name: prefix === undefined ? 'unknown' : `${prefix}${tag.local}`,
      attributes,
      children: [],
    };
    if (parent) parent.children.push(element);
    else root = element;
    stack.push(element);
  });
  parser.on('closetag', () => {
    stack.pop();
  });

  try {
    // No `error` handler: the parser throws at the first violation.
    parser.write(`<${ROOT} xmlns="${XHTML_NS}" xmlns:ac="${AC_NS}" xmlns:ri="${RI_NS}" xmlns:at="${AT_NS}">`);
    parser.write(storage);
    parser.write(`</${ROOT}>`);
    parser.close();
  } catch (error) {
    if (error instanceof ImportSourceFailureError || error instanceof ImportBundleError) throw error;
    // The parser's messages quote the input, so they are not passed on.
    throw invalid();
  }
  if (!root) throw invalid();
  return new StorageTree(root);
}

export const attributeOf = (element: XmlElement, name: string): string | undefined => element.attributes.find((attribute) => attribute.name === name)?.value;

export const elementChildren = (element: XmlElement): XmlElement[] => element.children.filter((child): child is XmlElement => child.type === 'element');

/** An account ID that can name a person: not empty, without control characters, and short enough for a reference. */
export function validAccountId(value: string | undefined): value is string {
  if (value === undefined || value === '') return false;
  // Every UTF-16 unit takes at least one byte, so a long value is refused without scanning it.
  if (value.length > IMPORT_LIMITS.refFieldBytes || Buffer.byteLength(value, 'utf8') > IMPORT_LIMITS.refFieldBytes) return false;
  return !/[\x00-\x1f\x7f-\x9f]/.test(value);
}

/** The valid account ids of `ri:user`, each once, in document order. */
export function collectUserIds(tree: StorageTree): readonly string[] {
  const ids = new Set<string>();
  const visit = (element: XmlElement): void => {
    if (element.name === 'ri:user') {
      const id = attributeOf(element, 'ri:account-id');
      if (validAccountId(id)) ids.add(id);
    }
    for (const child of element.children) if (child.type === 'element') visit(child);
  };
  visit(StorageTree.rootOf(tree));
  return [...ids];
}

/** The path of a child node, as diagnostics name a place in the storage. */
export const childPath = (at: string, index: number): string => (at === '' ? String(index) : `${at}/${index}`);
