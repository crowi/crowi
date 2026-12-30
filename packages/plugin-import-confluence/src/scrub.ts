/**
 * Removes URLs that carry credentials from a storage tree and from names, so that none reaches a bundle. A link loses
 * its destination and keeps its text; a URL written as text becomes a notice.
 */
import { credentialUrlRanges, normalizeSourceText, urlCarriesCredential } from '@crowi/import-contract';

import { attributeOf, childPath, type XmlElement, type XmlNode, type XmlText } from './storage';

export const CREDENTIAL_URL_NOTICE = '[Confluence: 認証情報を含む URL は移行していません]';

const EXTRA_PARAMETERS = ['jwt'];

const carriesCredential = (address: string): boolean => urlCarriesCredential(address, EXTRA_PARAMETERS);
const credentialRanges = (text: string) => credentialUrlRanges(text, EXTRA_PARAMETERS);

const holdsCredentialUrl = (text: string): boolean => credentialRanges(text).length > 0;

/** The text with every credential URL replaced by the notice. */
export function scrubText(text: string): string {
  let out = '';
  let kept = 0;
  for (const { from, to } of credentialRanges(text)) {
    out += `${text.slice(kept, from)}${CREDENTIAL_URL_NOTICE}`;
    kept = to;
  }
  return kept === 0 ? text : out + text.slice(kept);
}

const decoded = (value: string): string => {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
};

/** Whether a written body or one of its destinations still shows a credential URL, also behind escapes. */
export function stillCarriesCredential(body: string, addresses: readonly string[]): boolean {
  const plain = body.replace(/\\([!-/:-@[-`{-~])/g, '$1').replace(/&amp;/g, '&');
  return holdsCredentialUrl(plain) || addresses.some((address) => carriesCredential(address) || holdsCredentialUrl(decoded(address)));
}

/** Elements whose text runs together with the text around them, so that a URL split by formatting is found. */
const INLINE = new Set([
  'strong',
  'b',
  'em',
  'i',
  's',
  'del',
  'code',
  'tt',
  'span',
  'u',
  'sup',
  'sub',
  'big',
  'small',
  'a',
  'ac:inline-comment-marker',
  'ac:link',
  'ac:link-body',
  'ac:plain-text-link-body',
]);

const textNode = (value: string): XmlText => ({ type: 'text', value, cdata: false });
const span = (children: XmlNode[]): XmlElement => ({ type: 'element', name: 'span', attributes: [], children });
const paragraph = (children: XmlNode[]): XmlElement => ({ type: 'element', name: 'p', attributes: [], children });

const isResource = (node: XmlNode): boolean => node.type === 'element' && node.name.startsWith('ri:');

const shows = (element: XmlElement): boolean => element.children.some((child) => child.type === 'element' || child.value.trim() !== '');

const credentialAttribute = (element: XmlElement, name: string): boolean => {
  const value = attributeOf(element, name);
  return value !== undefined && carriesCredential(normalizeSourceText(value).text);
};

const urlResource = (element: XmlElement): boolean =>
  element.children.some((child) => child.type === 'element' && child.name === 'ri:url' && credentialAttribute(child, 'ri:value'));

interface Removal {
  /** The path of each place a URL was removed from. */
  positions: string[];
}

const childrenWithoutDestinations = (element: XmlElement, at: string, removal: Removal): XmlNode[] =>
  element.children.map((child, index) => (child.type === 'element' ? withoutDestinations(child, childPath(at, index), removal) : { ...child }));

/** The destinations first: they have their own rules, and what is left of them is read as text afterwards. */
function withoutDestinations(element: XmlElement, at: string, removal: Removal): XmlElement {
  const removed = (): void => {
    removal.positions.push(at);
  };
  if (element.name === 'a' && credentialAttribute(element, 'href')) {
    removed();
    const inner = childrenWithoutDestinations(element, at, removal);
    return span(shows(element) ? inner : [textNode(CREDENTIAL_URL_NOTICE)]);
  }
  if (element.name === 'img' && credentialAttribute(element, 'src')) {
    removed();
    return span([textNode(scrubText(attributeOf(element, 'alt') || CREDENTIAL_URL_NOTICE))]);
  }
  if (element.name === 'ac:link' && urlResource(element)) {
    removed();
    const body = element.children.find(
      (child): child is XmlElement => child.type === 'element' && (child.name === 'ac:link-body' || child.name === 'ac:plain-text-link-body'),
    );
    if (body && shows(body)) return span(childrenWithoutDestinations(body, at, removal));
    return span([textNode(CREDENTIAL_URL_NOTICE)]);
  }
  if (element.name === 'ac:image' && urlResource(element)) {
    removed();
    const title = attributeOf(element, 'ac:title');
    const children = childrenWithoutDestinations(element, at, removal);
    const rest = children.filter((_, index) => !isResource(element.children[index]));
    return span([
      textNode(scrubText(attributeOf(element, 'ac:alt') || CREDENTIAL_URL_NOTICE)),
      ...(title ? [paragraph([textNode(scrubText(title))])] : []),
      ...rest,
    ]);
  }
  if (element.name === 'ri:url' && credentialAttribute(element, 'ri:value')) {
    removed();
    return span([textNode(CREDENTIAL_URL_NOTICE)]);
  }
  const attributes = element.attributes.map((attribute) => {
    const value = scrubText(attribute.value);
    if (value === attribute.value) return attribute;
    removed();
    return { name: attribute.name, value };
  });
  return {
    type: 'element',
    name: element.name,
    attributes,
    children: childrenWithoutDestinations(element, at, removal),
  };
}

/** Scrubs the text of one run of inline content, which may be split over several nodes. */
function scrubRun(run: { node: XmlText; at: string }[], removal: Removal): void {
  if (run.length === 0) return;
  const joined = run.map((part) => part.node.value).join('');
  const ranges = credentialRanges(joined);
  if (ranges.length === 0) return;
  let offset = 0;
  let range = 0;
  for (const { node, at } of run) {
    const value = node.value;
    const end = offset + value.length;
    let out = '';
    let position = offset;
    while (range < ranges.length && ranges[range].from < end) {
      const { from, to } = ranges[range];
      if (from >= offset) {
        out += `${joined.slice(position, from)}${CREDENTIAL_URL_NOTICE}`;
        removal.positions.push(at);
      }
      position = Math.min(to, end);
      if (to > end) break;
      range += 1;
    }
    node.value = out + joined.slice(position, end);
    offset = end;
  }
}

function withoutTextUrls(root: XmlElement, removal: Removal): void {
  const run: { node: XmlText; at: string }[] = [];
  const flush = (): void => {
    scrubRun(run, removal);
    run.length = 0;
  };
  const visit = (element: XmlElement, at: string): void => {
    element.children.forEach((child, index) => {
      const childAt = childPath(at, index);
      if (child.type === 'text') {
        run.push({ node: child, at: childAt });
        return;
      }
      const inline = INLINE.has(child.name);
      if (!inline) flush();
      visit(child, childAt);
      if (!inline) flush();
    });
  };
  visit(root, '');
  flush();
}

/** A copy of the tree without credential URLs, and where each was removed from. */
export function scrubTree(root: XmlElement): { root: XmlElement; positions: readonly string[] } {
  const removal: Removal = { positions: [] };
  const copy = withoutDestinations(root, '', removal);
  withoutTextUrls(copy, removal);
  return { root: copy, positions: removal.positions };
}
