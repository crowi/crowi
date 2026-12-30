/**
 * Rewrites the destinations of one imported revision body to their Crowi values
 * and proves that nothing else changed: the text outside the replaced ranges,
 * the parse tree around them, and what the page shows.
 *
 * Every offset is a UTF-16 offset of the body; parser offsets get the BOM added.
 */
import {
  decodePagePathFromUrl,
  extractAttachmentId,
  KNOWN_HTML_ELEMENTS,
  pagePathToSafeHref,
  type RevisionMetaShape,
  UsernameSchema,
} from '@crowi/api-contract';
import { isReservedChromeId, safeDecodeFragment, sanitizeDisplayUrl, sanitizeIframeSrc } from '@crowi/api-contract/html-sanitizer';
import {
  type BodyDestinationKind,
  type BodyLocation,
  type BodyReferenceUse,
  type BodyRenderedEntry,
  type BodyRewriteInventory,
  type BodyRewriteSite,
  type BundleRef,
  createCrowiProfileProcessor,
  type DiagnosticId,
  enumerateBodyRewriteSites,
  IMPORT_LIMITS,
  type ImportBundleErrorCode,
} from '@crowi/import-contract';
import { attachmentFileUrl } from 'src/util/attachment-file-url';
import { decodeMetaLinkPaths, searchLinkCandidates } from 'src/util/link-detector';
import type { BodyLinkInput, BodyPreparationInput, ViewableHeadingAnchor } from './body-preparation';
import type { PlanRef } from './plan-types';

// ---------------------------------------------------------------------------------------------
// Issues
// ---------------------------------------------------------------------------------------------

export type BodyPreparationCode =
  | 'body-input-mismatch'
  | 'link-decision-missing'
  | 'source-address-visible'
  | 'empty-body-decision'
  | 'body-rewrite-mismatch'
  | 'body-too-large'
  | 'body-meta-too-large'
  | 'body-prepare-failed'
  | ImportBundleErrorCode;

/** Fixed codes, references and numbers only: never the body, an address or a username. */
export type BodyPreparationIssue = Readonly<{
  code: BodyPreparationCode;
  revision: PlanRef;
  link?: BundleRef<'link'>;
  offset?: number;
  diagnosticId?: DiagnosticId;
  observed?: number;
  limit?: number;
  originalBodyAvailable?: boolean;
}>;

export class BodyPreparationFailure extends Error {
  constructor(readonly issue: BodyPreparationIssue) {
    super(issue.code);
    this.name = 'BodyPreparationFailure';
  }
}

type IssueExtra = Omit<BodyPreparationIssue, 'code' | 'revision'>;

/** The entry point puts the revision into every issue; the checks below do not know it. */
const UNKNOWN_REVISION: PlanRef = 'helper/revision/root';

function fail(code: BodyPreparationCode, extra: IssueExtra = {}): never {
  throw new BodyPreparationFailure({ code, revision: UNKNOWN_REVISION, ...extra });
}

function mismatch(offset?: number, link?: BundleRef<'link'>): never {
  return fail('body-rewrite-mismatch', { offset, link });
}

// ---------------------------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------------------------

export type BodyReplacement = { start: number; end: number; before: string; after: string; linkRefs: readonly BundleRef<'link'>[] };

export type ExpectedBodyDestination = {
  linkRef: BundleRef<'link'>;
  location: BodyLocation;
  kind: BodyDestinationKind;
  address: string;
  query: string | null;
  fragment: string | null;
  definitionUses: readonly ('link' | 'image')[];
  referenceUses: readonly BodyReferenceUse[];
  label: string | null;
};

export type ExpectedBodyDisplay = {
  linkRef: BundleRef<'link'>;
  location: BodyLocation;
  label: string | null;
  title: string | null;
  identifier: string | null;
  inert: boolean;
  removed: boolean;
  tableCell: BodyLocation | null;
};

export type BodyRewrite = {
  body: string;
  replacements: readonly BodyReplacement[];
  destinations: readonly ExpectedBodyDestination[];
  displays: readonly ExpectedBodyDisplay[];
  sourceAddressesKept: number;
};

/** A body that a definition removal left blank becomes this. */
export const EMPTY_BODY_TEXT = '*This source revision has no body.*\n';
const UNKNOWN_LABEL = '参照先不明';

// ---------------------------------------------------------------------------------------------
// Source addresses
// ---------------------------------------------------------------------------------------------

const SCHEME_RE = /^[A-Za-z][A-Za-z0-9+.-]*:/;
/** A spelling with neither an ASCII letter or digit nor a non-ASCII character hides nothing. */
const HAS_NAME_RE = /[A-Za-z0-9]|\P{ASCII}/u;
const WORD_RE = /[A-Za-z0-9_-]/;

const isPathForm = (value: string): boolean => HAS_NAME_RE.test(value) && !value.startsWith('#') && (SCHEME_RE.test(value) || value.includes('/'));

/**
 * The spellings of a source or unresolved destination that must not stay in the
 * text, NFC normalized. A mention's username is not an address, and has no path form.
 */
export function secretSpellings(record: BodyLinkInput['record'], address: string = record.destination.raw): string[] {
  if (record.classification.type === 'external') return [];
  const values = [record.destination.raw, address].flatMap((value) => [value, safeDecodeFragment(value)]);
  return [...new Set(values.map((value) => value.normalize('NFC')))].filter(isPathForm);
}

interface TrieNode {
  next: Map<string, TrieNode>;
  end: boolean;
}

class Secrets {
  private readonly root: TrieNode = { next: new Map(), end: false };
  private readonly all = new Set<string>();

  add(spelling: string): void {
    if (this.all.has(spelling)) return;
    this.all.add(spelling);
    let node = this.root;
    for (let i = 0; i < spelling.length; i++) {
      let child = node.next.get(spelling[i]);
      if (!child) {
        child = { next: new Map(), end: false };
        node.next.set(spelling[i], child);
      }
      node = child;
    }
    node.end = true;
  }

  /** The non-overlapping occurrences of an address in `text`, each bounded by non-word characters. */
  private find(text: string): Array<[number, number]> {
    const found: Array<[number, number]> = [];
    for (let i = 0; i < text.length; i++) {
      if (i > 0 && WORD_RE.test(text[i - 1])) continue;
      let node: TrieNode | undefined = this.root;
      let end = -1;
      for (let j = i; j < text.length; j++) {
        node = node.next.get(text[j]);
        if (!node) break;
        if (node.end && (j + 1 === text.length || !WORD_RE.test(text[j + 1]))) end = j + 1;
      }
      if (end < 0) continue;
      found.push([i, end]);
      i = end - 1;
    }
    return found;
  }

  in(text: string): boolean {
    return this.all.size > 0 && this.find(text.normalize('NFC')).length > 0;
  }

  /** Whether the whole text is one of the addresses, and whether only as NFC. */
  whole(text: string): 'exact' | 'normalized' | null {
    const trimmed = text.trim();
    if (!this.all.has(trimmed.normalize('NFC'))) return null;
    return trimmed === trimmed.normalize('NFC') ? 'exact' : 'normalized';
  }

  /** `text` with the addresses replaced; all of it when they cannot be matched in the text as spelled. */
  scrub(text: string): string {
    const normalized = text.normalize('NFC');
    const found = this.find(normalized);
    if (found.length === 0) return text;
    const spans = normalized === text ? found : this.find(text);
    if (spans.length !== found.length) return UNKNOWN_LABEL;
    let out = '';
    let at = 0;
    for (const [start, end] of spans) {
      out += text.slice(at, start) + UNKNOWN_LABEL;
      at = end;
    }
    return out + text.slice(at);
  }
}

// ---------------------------------------------------------------------------------------------
// Indexes over what is shown
// ---------------------------------------------------------------------------------------------

const rangeKey = ({ start, end }: { start: number; end: number }): string => `${start}:${end}`;

/** Index of the first item `isBefore` is false for. */
function partitionPoint<T>(items: readonly T[], isBefore: (item: T) => boolean): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (isBefore(items[mid])) low = mid + 1;
    else high = mid;
  }
  return low;
}

const CONTAINER_TAGS: ReadonlySet<string> = new Set(['a', 'img', 'iframe']);

interface ShownConfiguration {
  /** Entries under one link, by that link's range, in document order. */
  byLink: Map<string, BodyRenderedEntry[]>;
  /** `a`, `img` and `iframe` entries by their own range. */
  byRange: Map<string, BodyRenderedEntry[]>;
  /** The same, ascending by start; they never nest in one another except an `img` inside an `a`. */
  containers: Map<string, BodyRenderedEntry[]>;
  texts: BodyRenderedEntry[];
}

export function push<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

class Shown {
  readonly configurations = new Map<string, ShownConfiguration>();

  constructor(rendered: readonly BodyRenderedEntry[]) {
    for (const entry of rendered) {
      let shown = this.configurations.get(entry.configuration);
      if (!shown) {
        shown = { byLink: new Map(), byRange: new Map(), containers: new Map(), texts: [] };
        this.configurations.set(entry.configuration, shown);
      }
      if (entry.linkLocation) push(shown.byLink, rangeKey(entry.linkLocation), entry);
      if (entry.tagName === null) shown.texts.push(entry);
      else if (CONTAINER_TAGS.has(entry.tagName)) {
        push(shown.byRange, rangeKey(entry.location), entry);
        push(shown.containers, entry.tagName, entry);
      }
    }
    for (const shown of this.configurations.values()) {
      shown.texts.sort((a, b) => a.location.start - b.location.start);
      for (const list of shown.containers.values()) list.sort((a, b) => a.location.start - b.location.start);
    }
  }

  get(configuration: string): ShownConfiguration | undefined {
    return this.configurations.get(configuration) ?? this.configurations.get(configuration.replace(/^katex\//, 'core/'));
  }

  /** The `tag` element whose range holds `range`. */
  static containing(shown: ShownConfiguration, tag: string, range: { start: number; end: number }): BodyRenderedEntry | undefined {
    const list = shown.containers.get(tag) ?? [];
    const found = list[partitionPoint(list, (entry) => entry.location.start <= range.start) - 1];
    return found && found.location.end >= range.end ? found : undefined;
  }

  static textsWithin(shown: ShownConfiguration, range: { start: number; end: number }): string {
    let at = partitionPoint(shown.texts, (entry) => entry.location.start < range.start);
    let out = '';
    for (; at < shown.texts.length && shown.texts[at].location.start < range.end; at++) {
      if (shown.texts[at].location.end <= range.end) out += shown.texts[at].text;
    }
    return out;
  }
}

/** The element of one configuration that shows a link of `kind` written at `range`. */
function linkElement(shown: ShownConfiguration, kind: BodyDestinationKind, range: { start: number; end: number }): BodyRenderedEntry | undefined {
  if (kind === 'html-link') return Shown.containing(shown, 'a', range);
  if (kind === 'html-image') return Shown.containing(shown, 'img', range);
  if (kind === 'html-frame') return Shown.containing(shown, 'iframe', range);
  return shown.byRange.get(rangeKey(range))?.[0];
}

/** What a link shows: its element, then everything inside it. */
function underLink(shown: ShownConfiguration, element: BodyRenderedEntry): BodyRenderedEntry[] {
  if (element.tagName === 'a') return shown.byLink.get(rangeKey(element.location)) ?? [element];
  return [element];
}

// ---------------------------------------------------------------------------------------------
// Writing Markdown and HTML
// ---------------------------------------------------------------------------------------------

const oneLine = (text: string): string => text.replace(/\r\n?|\n/g, ' ');

const escapeLabel = (text: string): string => oneLine(text).replace(/[\\`*_[\]<>&~$|]/g, '\\$&');

const escapeAttribute = (value: string): string => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Every ASCII punctuation as a character reference, so that inline content stays text. */
const encodeText = (value: string): string => oneLine(value).replace(/[!-/:-@[-`{-~]/g, (char) => `&#${char.charCodeAt(0)};`);

export function longestBacktickRun(value: string): number {
  let longest = 0;
  for (const run of value.matchAll(/`+/g)) longest = Math.max(longest, run[0].length);
  return longest;
}

function inlineCode(value: string, inTable: boolean): string {
  const fence = '`'.repeat(longestBacktickRun(value) + 1);
  const spaced = value.startsWith(' ') && value.endsWith(' ') && value.trim() !== '';
  const pad = value.startsWith('`') || value.endsWith('`') || spaced ? ' ' : '';
  return `${fence}${pad}${inTable ? value.replace(/\|/g, '\\|') : value}${pad}${fence}`;
}

/** The whole `<iframe>` element with nothing but whitespace inside. */
const EMPTY_IFRAME_RE = /^<iframe(?:[\s/]+[^\s"'<>/=`]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+))?)*[\s/]*>\s*<\/iframe\s*>$/i;
/** What may stand before an element that opens an HTML block. */
const LINE_LEAD_RE = /^(?:[ \t>]|[-+*](?=[ \t])|\d{1,9}[.)](?=[ \t]))*$/;

/** Everything `LINE_LEAD_RE` can consist of; anything else ends the walk back. */
const LINE_LEAD_CHAR_RE = /[ \t>+*.)0-9\uFEFF-]/;

/** Walks back over lead characters only, so that many elements on one long line stay linear. */
const isLineStart = (body: string, at: number): boolean => {
  let start = at;
  while (start > 0 && LINE_LEAD_CHAR_RE.test(body[start - 1])) start -= 1;
  if (start > 0 && body[start - 1] !== '\n' && body[start - 1] !== '\r') return false;
  return LINE_LEAD_RE.test(body.slice(start, at).replace(/^\uFEFF/, ''));
};

const escapedBang = (body: string, at: number): boolean => {
  if (body[at - 1] !== '!') return false;
  let backslashes = 0;
  while (body[at - 2 - backslashes] === '\\') backslashes += 1;
  return backslashes % 2 === 0;
};

const useKind = (use: BodyReferenceUse): 'link' | 'image' => (use.kind === 'image' ? 'image' : 'link');

// ---------------------------------------------------------------------------------------------
// Targets
// ---------------------------------------------------------------------------------------------

const usedAsImage = (site: BodyRewriteSite): boolean =>
  site.destination.kind === 'image' || site.destination.kind === 'html-image' || (site.destination.definitionUses?.includes('image') ?? false);

const isLoopback = (hostname: string): boolean => hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]';

/** Whether an external address may stay: absolute http(s), no credentials, outside this wiki, shown by the sanitizer. */
function externalAllowed(input: BodyPreparationInput, site: BodyRewriteSite, url: string): boolean {
  if (!/^https?:\/\/[^/?#]/i.test(url)) return false;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (!parsed.hostname || parsed.username !== '' || parsed.password !== '') return false;
  if (input.targetOrigins.includes(parsed.origin)) return false;
  if (input.includeLoopback && isLoopback(parsed.hostname)) return false;
  if (site.destination.kind === 'html-frame') {
    const origins = input.targetOrigins.length > 0 ? input.targetOrigins : ['https://crowi-import-probe.invalid'];
    return origins.every((origin) => sanitizeIframeSrc(url, { webOrigin: origin, apiOrigin: origin, artifactOrigin: null }) === url);
  }
  return sanitizeDisplayUrl(url, usedAsImage(site) ? 'src' : 'href') === url;
}

/** The href written for an internal target, checked against what a reader resolves it to. */
function internalHref(input: BodyPreparationInput, site: BodyRewriteSite, link: BodyLinkInput): string {
  const { target, record } = link;
  const offset = site.destination.location.start;
  const unfit = (): never => fail('link-decision-missing', { offset, link: record.ref });
  let href: string;
  let path: string | null = null;
  if (target.kind === 'page') {
    const ownFragment = site.destination.address.startsWith('#') && record.classification.type === 'source' && target.path === input.pagePath;
    if (ownFragment && target.fragment) href = `#${encodeURIComponent(target.fragment.anchorId)}`;
    else {
      path = target.path;
      href = pagePathToSafeHref(target.path, target.fragment?.anchorId ?? null);
    }
  } else if (target.kind === 'person') {
    if (!UsernameSchema.safeParse(target.username).success) unfit();
    path = `/user/${target.username}`;
    href = pagePathToSafeHref(path, null);
  } else if (target.kind === 'attachment') {
    href = attachmentFileUrl(target.attachmentId);
  } else {
    return unfit();
  }
  if (/[\\<>\r\n&]/.test(href)) mismatch(offset, record.ref);
  if (path !== null && decodePagePathFromUrl(href.split('#')[0]) !== path) mismatch(offset, record.ref);
  const attachmentId = extractAttachmentId(href);
  if (attachmentId !== (target.kind === 'attachment' ? target.attachmentId.toLowerCase() : null)) mismatch(offset, record.ref);
  return href;
}

// ---------------------------------------------------------------------------------------------
// Rewriting
// ---------------------------------------------------------------------------------------------

/** A site with what will be expected of it once the replacements are applied. */
interface Planned {
  link: BodyLinkInput;
  site: BodyRewriteSite;
  /** The range in the original body whose replacement decides where the destination is afterwards. */
  composed?: { replacement: BodyReplacement; prefix: number };
  expected?: { kind: BodyDestinationKind; address: string; query: string | null; fragment: string | null };
  label: string | null;
  title: string | null;
}

interface Rewriting {
  input: BodyPreparationInput;
  body: string;
  secrets: Secrets;
  original: Shown;
  replacements: BodyReplacement[];
  /** Links whose source address is left in the visible text. */
  kept: Set<BundleRef<'link'>>;
}

function replace(state: Rewriting, range: { start: number; end: number }, after: string, linkRef: BundleRef<'link'>): BodyReplacement {
  const replacement: BodyReplacement = { start: range.start, end: range.end, before: state.body.slice(range.start, range.end), after, linkRefs: [linkRef] };
  state.replacements.push(replacement);
  return replacement;
}

/** The address stays where it can be read: stop, or count it. */
function visible(state: Rewriting, planned: { link: BodyLinkInput; site: BodyRewriteSite }): void {
  const linkRef = planned.link.record.ref;
  if (state.input.sourceAddressText === 'stop') fail('source-address-visible', { offset: planned.site.destination.location.start, link: linkRef });
  state.kept.add(linkRef);
}

const DISPLAY_CONFIGURATION = 'core/source/plain/flat/strict';

/** The text (or alt) a link shows, as the page renders it. */
function displayed(state: Rewriting, kind: BodyDestinationKind, range: { start: number; end: number }, fallback: string): string {
  const configurations = [state.original.configurations.get(DISPLAY_CONFIGURATION), ...state.original.configurations.values()];
  for (const shown of configurations) {
    if (!shown) continue;
    const element = linkElement(shown, kind, range);
    if (element) return element.tagName === 'img' ? (element.alt ?? '') : element.text;
  }
  for (const shown of configurations) {
    const text = shown ? Shown.textsWithin(shown, range) : '';
    if (text !== '') return text;
  }
  return fallback;
}

/** Visible remains of an address that no replacement can reach: the content of an element, or a title inside it. */
function addressUnder(state: Rewriting, kind: BodyDestinationKind, range: { start: number; end: number }): boolean {
  for (const shown of state.original.configurations.values()) {
    const element = linkElement(shown, kind, range);
    if (!element) continue;
    for (const entry of underLink(shown, element)) {
      if (entry !== element && entry.title !== null && state.secrets.in(entry.title)) return true;
      if (kind === 'html-link' && (state.secrets.in(entry.text) || (entry.alt !== null && state.secrets.in(entry.alt)))) return true;
    }
  }
  return false;
}

type LabelAction = { kind: 'keep' } | { kind: 'set'; text: string } | { kind: 'visible' };

/** What happens to the label of a link that stays a link. `addressShown`: the construct shows the address itself. */
function labelAction(state: Rewriting, display: string, rawLabel: string | null, href: string, addressShown: boolean): LabelAction {
  const whole = state.secrets.whole(display);
  if (addressShown || whole === 'exact') return display === href ? { kind: 'keep' } : { kind: 'set', text: href };
  if (whole === 'normalized') return { kind: 'set', text: UNKNOWN_LABEL };
  if (display === href) return { kind: 'keep' };
  const inDisplay = state.secrets.in(display);
  if (!inDisplay && (rawLabel === null || !state.secrets.in(rawLabel))) return { kind: 'keep' };
  // Without a label token the link is written anew from what it shows.
  return rawLabel === null || rawLabel === display ? { kind: 'set', text: state.secrets.scrub(display) } : { kind: 'visible' };
}

/** Whether a title holds an address, in the value read or as spelled. */
const titleHoldsAddress = (state: Rewriting, site: BodyRewriteSite): boolean =>
  (site.title !== null && state.secrets.in(site.title)) ||
  site.titleTokens.some((token) => state.secrets.in(token.value) || state.secrets.in(state.body.slice(token.location.start, token.location.end)));

/** Removes every spelling of the title, with the whitespace before it when that leaves the rest intact. */
function removeTitle(state: Rewriting, planned: Planned): void {
  const { site, link } = planned;
  if (site.titleTokens.length === 0) fail('import.link.unlocated_destination', { offset: site.destination.location.start, link: link.record.ref });
  for (const { location } of site.titleTokens) {
    let start = location.start;
    if (/^[\s/>)]?$/.test(state.body[location.end] ?? '')) {
      while (start > 0 && /[ \t\r\n]/.test(state.body[start - 1])) start -= 1;
    }
    replace(state, { start, end: location.end }, '', link.record.ref);
  }
  planned.title = null;
}

const expectedUrl = (kind: BodyDestinationKind, href: string): Planned['expected'] => {
  const hash = href.indexOf('#');
  return { kind, address: href, query: null, fragment: hash < 0 ? null : href.slice(hash + 1) };
};

const originalExpected = (site: BodyRewriteSite): Planned['expected'] => ({
  kind: site.destination.kind,
  address: site.destination.address,
  query: site.destination.destination.query,
  fragment: site.destination.destination.fragment,
});

/** Replaces the whole construct with a label that cannot be clicked. */
function inertConstruct(state: Rewriting, range: { start: number; end: number }, label: string, inTable: boolean, linkRef: BundleRef<'link'>): BodyReplacement {
  return replace(state, range, inlineCode(label, inTable), linkRef);
}

function inertLabel(state: Rewriting, display: string, addressShown: boolean): string {
  if (addressShown || state.secrets.whole(display) !== null) return UNKNOWN_LABEL;
  const label = state.secrets.scrub(oneLine(display));
  return label === '' ? UNKNOWN_LABEL : label;
}

/** Whether the construct writes the address where the label belongs: an autolink, a bare URL, `[[/path]]`. */
function showsAddress(body: string, site: BodyRewriteSite): boolean {
  const { kind, location, address } = site.destination;
  if (kind === 'link') return body[location.start] !== '[';
  if (kind !== 'wikilink') return false;
  return !body.slice(location.start, location.end).includes('|') && (address.includes('/') || SCHEME_RE.test(address));
}

function rewriteHtml(state: Rewriting, planned: Planned, displays: PendingDisplay[]): void {
  const { link, site } = planned;
  const { kind, location } = site.destination;
  const linkRef = link.record.ref;
  const attribute = kind === 'html-link' ? 'href' : 'src';
  const titled = titleHoldsAddress(state, site);
  const inert = link.target.kind === 'inert';

  if (kind === 'html-frame') {
    if (inert) return rewriteIframe(state, planned, displays);
    if (link.target.kind !== 'external') fail('link-decision-missing', { offset: location.start, link: linkRef });
    planned.expected = originalExpected(site);
    if (titled) removeTitle(state, planned);
    return;
  }

  // The alt is read from the tag: an image whose address the sanitizer refuses is shown as its alt alone.
  const altShown = kind === 'html-image' && site.label !== null && state.secrets.in(site.label);
  if (altShown || addressUnder(state, kind, location)) visible(state, planned);
  if (inert) {
    replace(state, location, '', linkRef);
  } else if (link.target.kind === 'external') {
    planned.expected = originalExpected(site);
  } else {
    const href = internalHref(state.input, site, link);
    if (sanitizeDisplayUrl(href, attribute) !== href) mismatch(location.start, linkRef);
    replace(state, location, `${attribute}="${escapeAttribute(href)}"`, linkRef);
    planned.expected = expectedUrl(kind, href);
  }
  if (titled) removeTitle(state, planned);
  if (inert) displays.push({ planned, range: location, label: null, inert: true, title: planned.title });
}

function rewriteIframe(state: Rewriting, planned: Planned, displays: PendingDisplay[]): void {
  const { link, site } = planned;
  const element = site.elementLocation;
  const offset = site.destination.location.start;
  if (!element || !EMPTY_IFRAME_RE.test(state.body.slice(element.start, element.end))) mismatch(offset, link.record.ref);
  const title = site.title === null ? '' : state.secrets.scrub(oneLine(site.title));
  const label = title.trim() === '' ? UNKNOWN_LABEL : title;
  const tag = isLineStart(state.body, element.start) ? 'div' : 'span';
  const replacement = replace(state, element, `<${tag}>${encodeText(label)}</${tag}>`, link.record.ref);
  displays.push({ planned, range: element, label, inert: true, title: null, replacement });
}

interface PendingDisplay {
  planned: Planned;
  /** The range in the original body. */
  range: { start: number; end: number };
  label: string | null;
  inert: boolean;
  title: string | null;
  replacement?: BodyReplacement;
  /** For a use of a definition. */
  use?: BodyReferenceUse;
  removed?: boolean;
}

function rewriteMarkdown(state: Rewriting, planned: Planned, displays: PendingDisplay[]): void {
  const { link, site } = planned;
  const { kind, location } = site.destination;
  const { body } = state;
  const linkRef = link.record.ref;
  const image = kind === 'image';
  const addressShown = showsAddress(body, site);
  const display = displayed(state, kind, location, site.label ?? '');

  if (link.target.kind === 'inert') {
    // A title inside the label goes with the link, but it showed an address the operator has to know of.
    if (kind !== 'mention' && state.input.sourceAddressText === 'stop' && addressUnder(state, kind, location)) visible(state, planned);
    const label = kind === 'mention' ? `@${site.destination.address}` : inertLabel(state, display, addressShown);
    const replacement = inertConstruct(state, location, label, site.tableCell !== null, linkRef);
    displays.push({ planned, range: location, label, inert: true, title: null, replacement });
    return;
  }

  if (kind === 'mention') {
    if (link.target.kind !== 'person') fail('link-decision-missing', { offset: location.start, link: linkRef });
    const { username } = link.target;
    if (!UsernameSchema.safeParse(username).success) fail('link-decision-missing', { offset: location.start, link: linkRef });
    replace(state, location, `@${username.replace(/_/g, '\\_')}`, linkRef);
    planned.expected = { kind, address: username, query: null, fragment: null };
    planned.label = `@${username}`;
    return;
  }

  if (addressUnder(state, kind, location)) visible(state, planned);
  const rawLabel = site.labelToken ? body.slice(site.labelToken.start, site.labelToken.end) : null;
  const removing = titleHoldsAddress(state, site);

  if (link.target.kind === 'external') {
    planned.expected = originalExpected(site);
    planned.title = site.title;
    if (state.secrets.in(display) || (rawLabel !== null && state.secrets.in(rawLabel))) visible(state, planned);
    if (removing) removeTitle(state, planned);
    return;
  }

  const href = internalHref(state.input, site, link);
  if (sanitizeDisplayUrl(href, image ? 'src' : 'href') !== href) mismatch(location.start, linkRef);
  const writtenKind: BodyDestinationKind = image ? 'image' : 'link';
  planned.expected = expectedUrl(writtenKind, href);
  const action = labelAction(state, display, rawLabel, href, addressShown);
  if (action.kind === 'visible') visible(state, planned);
  if (action.kind === 'set') planned.label = oneLine(action.text);

  // A raw-space link is plain text to the parser, so it becomes a link as a whole.
  if (site.destinationToken && (kind === 'link' || kind === 'image')) {
    replace(state, site.destinationToken, `<${href}>`, linkRef);
    if (action.kind === 'set') {
      if (!site.labelToken) mismatch(location.start, linkRef);
      replace(state, site.labelToken, escapeLabel(action.text), linkRef);
    }
    if (removing) removeTitle(state, planned);
    return;
  }

  // No destination token to replace: the link is written anew.
  let label: string;
  if (action.kind === 'set') label = escapeLabel(action.text);
  else if (rawLabel !== null) label = rawLabel;
  else label = escapeLabel(site.label ?? '');
  let title = '';
  if (removing) planned.title = null;
  else if (site.title !== null) {
    const token = site.titleTokens[0];
    if (!token) fail('import.link.unlocated_destination', { offset: location.start, link: linkRef });
    title = ` ${body.slice(token.location.start, token.location.end)}`;
  }
  const bang = !image && escapedBang(body, location.start);
  const start = bang ? location.start - 1 : location.start;
  const written = `${bang ? '\\!' : ''}${image ? '!' : ''}[${label}](<${href}>${title})`;
  const replacement = replace(state, { start, end: location.end }, written, linkRef);
  planned.composed = { replacement, prefix: bang ? 2 : 0 };
}

function rewriteDefinition(state: Rewriting, planned: Planned, displays: PendingDisplay[]): void {
  const { link, site } = planned;
  const { location } = site.destination;
  const linkRef = link.record.ref;

  if (link.target.kind === 'inert') {
    replace(state, location, '', linkRef);
    displays.push({ planned, range: location, label: null, inert: true, title: null, removed: true });
    for (const use of site.referenceUses) {
      const label = inertLabel(state, displayed(state, useKind(use), use.location, use.label), false);
      const replacement = inertConstruct(state, use.location, label, use.tableCell !== null, linkRef);
      displays.push({ planned, range: use.location, label, inert: true, title: null, replacement, use });
    }
    return;
  }

  // The identifier and every use stay as written, so an address in them cannot be taken out.
  const identifierText = site.identifierToken ? state.body.slice(site.identifierToken.start, site.identifierToken.end) : '';
  let shows = state.secrets.in(identifierText) || (site.identifier !== null && state.secrets.in(site.identifier));
  for (const use of site.referenceUses) {
    const kind = useKind(use);
    const identifier = use.identifierToken ? state.body.slice(use.identifierToken.start, use.identifierToken.end) : use.identifier;
    shows ||= state.secrets.in(identifier) || state.secrets.in(displayed(state, kind, use.location, use.label)) || addressUnder(state, kind, use.location);
  }
  if (shows) visible(state, planned);

  if (link.target.kind === 'external') {
    planned.expected = originalExpected(site);
  } else {
    if (!site.destinationToken) fail('import.link.unlocated_destination', { offset: location.start, link: linkRef });
    const href = internalHref(state.input, site, link);
    if (sanitizeDisplayUrl(href, 'href') !== href) mismatch(location.start, linkRef);
    if (usedAsImage(site) && sanitizeDisplayUrl(href, 'src') !== href) mismatch(location.start, linkRef);
    replace(state, site.destinationToken, `<${href}>`, linkRef);
    planned.expected = expectedUrl('definition', href);
  }
  if (titleHoldsAddress(state, site)) removeTitle(state, planned);
  displays.push({ planned, range: location, label: null, inert: false, title: planned.title });
  for (const use of site.referenceUses) displays.push({ planned, range: use.location, label: null, inert: false, title: planned.title, use });
}

/** Sorted, without the repeats several uses or profiles make, and refusing any overlap. */
function ordered(body: string, replacements: BodyReplacement[], sites: readonly Planned[]): BodyReplacement[] {
  replacements.sort((a, b) => a.start - b.start || a.end - b.end);
  const out: BodyReplacement[] = [];
  for (const replacement of replacements) {
    const previous = out[out.length - 1];
    if (previous && previous.start === replacement.start && previous.end === replacement.end && previous.after === replacement.after) {
      previous.linkRefs = [...new Set([...previous.linkRefs, ...replacement.linkRefs])];
      continue;
    }
    if (previous && replacement.start < previous.end) mismatch(replacement.start, replacement.linkRefs[0]);
    out.push(replacement);
  }

  for (const replacement of out) {
    const { start, end } = replacement;
    if (start < 0 || end > body.length || start >= end || body.slice(start, end) !== replacement.before) mismatch(start);
    for (const at of [start, end]) {
      if (/[\uDC00-\uDFFF]/.test(body[at] ?? '') && /[\uD800-\uDBFF]/.test(body[at - 1] ?? '')) mismatch(start);
    }
    // A replacement may touch no destination other than its own.
    let i = partitionPoint(sites, (planned) => planned.site.destination.location.end <= start);
    for (; i < sites.length && sites[i].site.destination.location.start < end; i++) {
      if (!replacement.linkRefs.includes(sites[i].link.record.ref)) mismatch(start, replacement.linkRefs[0]);
    }
  }
  return out;
}

/** Joins the body once, from the end, after checking the size it will have. */
function apply(body: string, replacements: readonly BodyReplacement[]): string {
  let bytes = Buffer.byteLength(body, 'utf8');
  for (const { before, after } of replacements) bytes += Buffer.byteLength(after, 'utf8') - Buffer.byteLength(before, 'utf8');
  if (bytes > IMPORT_LIMITS.bodyBytes) fail('body-too-large', { observed: bytes, limit: IMPORT_LIMITS.bodyBytes });

  const parts: string[] = [];
  let end = body.length;
  for (let i = replacements.length - 1; i >= 0; i--) {
    const replacement = replacements[i];
    parts.push(body.slice(replacement.end, end), replacement.after);
    end = replacement.start;
  }
  parts.push(body.slice(0, end));
  return parts.reverse().join('');
}

interface Moved {
  start: number;
  end: number;
  newStart: number;
  newEnd: number;
  after: string;
}

/** Offsets between the original and the rewritten body. */
class Offsets {
  readonly moved: Moved[] = [];

  constructor(replacements: readonly BodyReplacement[]) {
    let delta = 0;
    for (const { start, end, after } of replacements) {
      this.moved.push({ start, end, newStart: start + delta, newEnd: start + delta + after.length, after });
      delta += after.length - (end - start);
    }
  }

  /** An original offset outside every replaced range, or on its edge. */
  forward(offset: number): number {
    const last = this.moved[partitionPoint(this.moved, (m) => m.end <= offset) - 1];
    return last ? offset + last.newEnd - last.end : offset;
  }

  location({ start, end }: { start: number; end: number }): BodyLocation {
    return { start: this.forward(start), end: this.forward(end), unit: 'utf16' };
  }

  /** The original range of a rewritten one that no label change touches. */
  back({ start, end }: { start: number; end: number }): { start: number; end: number } | null {
    const backStart = (offset: number): number | null => {
      const m = this.moved[partitionPoint(this.moved, (item) => item.newStart <= offset) - 1];
      if (!m) return offset;
      if (offset === m.newStart) return m.start;
      if (offset >= m.newEnd) return offset - m.newEnd + m.end;
      return m.after.startsWith('\\!') && offset === m.newStart + 2 ? m.start + 1 : null;
    };
    const backEnd = (offset: number): number | null => {
      const m = this.moved[partitionPoint(this.moved, (item) => item.newStart < offset) - 1];
      if (!m) return offset;
      if (offset >= m.newEnd) return offset - m.newEnd + m.end;
      return null;
    };
    const from = backStart(start);
    const to = backEnd(end);
    return from === null || to === null ? null : { start: from, end: to };
  }

  /** Whether `[start, end)` of one side lies within a replaced range. */
  replaced(side: 'before' | 'after', start: number, end: number): boolean {
    const startOf = (m: Moved): number => (side === 'before' ? m.start : m.newStart);
    const m = this.moved[partitionPoint(this.moved, (item) => startOf(item) <= start) - 1];
    return m !== undefined && end <= (side === 'before' ? m.end : m.newEnd);
  }
}

export function rewriteImportedBody(input: BodyPreparationInput, inventory: BodyRewriteInventory): BodyRewrite {
  const body = input.revision?.body ?? mismatch();
  const secrets = new Secrets();
  const byStart = new Map(input.links.map((link) => [link.record.location.start, link]));
  if (inventory.sites.length !== input.links.length) mismatch();

  const planned: Planned[] = inventory.sites.map((site) => {
    const { location } = site.destination;
    const link = byStart.get(location.start);
    if (!link || link.record.location.end !== location.end) return mismatch(location.start);
    for (const spelling of secretSpellings(link.record, site.destination.address)) secrets.add(spelling);
    return { link, site, label: null, title: site.title };
  });

  const state: Rewriting = { input, body, secrets, original: new Shown(inventory.rendered), replacements: [], kept: new Set() };
  const displays: PendingDisplay[] = [];

  // A use that two profiles give to different definitions must get the same treatment from both.
  const uses = new Map<string, boolean>();
  for (const { link, site } of planned) {
    for (const use of site.referenceUses) {
      const inert = link.target.kind === 'inert';
      const seen = uses.get(rangeKey(use.location));
      if (seen !== undefined && seen !== inert) mismatch(use.location.start, link.record.ref);
      uses.set(rangeKey(use.location), inert);
    }
  }

  for (const item of planned) {
    const { kind, location } = item.site.destination;
    const { target, record } = item.link;
    const offset = location.start;
    if (target.kind !== 'inert') {
      if (usedAsImage(item.site) && target.kind !== 'attachment' && target.kind !== 'external') fail('link-decision-missing', { offset, link: record.ref });
      if (target.kind === 'external') {
        if (kind === 'wikilink' || kind === 'raw-space-link' || kind === 'mention' || !externalAllowed(input, item.site, target.url)) {
          fail('link-decision-missing', { offset, link: record.ref });
        }
        if (extractAttachmentId(target.url) !== null) mismatch(offset, record.ref);
      }
    }

    const count = displays.length;
    if (kind === 'definition') rewriteDefinition(state, item, displays);
    else if (kind === 'html-link' || kind === 'html-image' || kind === 'html-frame') rewriteHtml(state, item, displays);
    else rewriteMarkdown(state, item, displays);
    // A link that stays one shows its (possibly new) label where it was written.
    if (displays.length === count && kind !== 'definition') {
      displays.push({
        planned: item,
        range: location,
        label: item.label,
        inert: false,
        title: item.title,
        replacement: item.composed?.replacement,
      });
    }
  }

  const replacements = ordered(body, state.replacements, planned);
  const rewritten = apply(body, replacements);
  const sourceAddressesKept = state.kept.size;
  if (rewritten.trim() === '') return { body: EMPTY_BODY_TEXT, replacements, destinations: [], displays: [], sourceAddressesKept };

  const offsets = new Offsets(replacements);
  const newRange = (replacement: BodyReplacement, prefix = 0): BodyLocation => {
    const moved = offsets.moved[partitionPoint(offsets.moved, (m) => m.start < replacement.start)];
    return { start: moved.newStart + prefix, end: moved.newEnd, unit: 'utf16' };
  };
  const inRewritten = ({ composed, site }: Planned): BodyLocation =>
    composed ? newRange(composed.replacement, composed.prefix) : offsets.location(site.destination.location);

  const destinations: ExpectedBodyDestination[] = planned.flatMap((item) => {
    if (!item.expected) return [];
    return [
      {
        linkRef: item.link.record.ref,
        location: inRewritten(item),
        ...item.expected,
        definitionUses: item.site.destination.definitionUses ?? [],
        referenceUses: item.site.referenceUses.map((use) => ({
          ...use,
          location: offsets.location(use.location),
          identifierToken: use.identifierToken && offsets.location(use.identifierToken),
          tableCell: use.tableCell && offsets.location(use.tableCell),
        })),
        label: item.label,
      },
    ];
  });

  const expectedDisplays: ExpectedBodyDisplay[] = displays.map(({ planned: item, range, label, inert, title, replacement, use, removed }) => {
    const cell = use ? use.tableCell : item.site.tableCell;
    let location: BodyLocation;
    if (item.composed && !inert) location = inRewritten(item);
    else if (replacement) location = newRange(replacement);
    else location = offsets.location(range);
    return {
      linkRef: item.link.record.ref,
      location,
      label,
      title,
      identifier: item.site.destination.kind === 'definition' && !use ? item.site.identifier : null,
      inert,
      removed: removed ?? false,
      tableCell: cell && offsets.location(cell),
    };
  });

  return { body: rewritten, replacements, destinations, displays: expectedDisplays, sourceAddressesKept };
}

// ---------------------------------------------------------------------------------------------
// Verification
// ---------------------------------------------------------------------------------------------

interface ParsedNode {
  type: string;
  value?: unknown;
  children?: ParsedNode[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

/** Every positioned node but text and what a replaced range holds, in document order. */
function skeleton(
  body: string,
  profile: 'core' | 'katex',
  offsets: Offsets,
  side: 'before' | 'after',
  inlineCodes?: Map<string, string>,
): Array<[string, number, number]> {
  const bom = body.charCodeAt(0) === 0xfeff ? 1 : 0;
  const out: Array<[string, number, number]> = [];
  const stack: ParsedNode[] = [createCrowiProfileProcessor(profile).parse(body) as unknown as ParsedNode];
  while (stack.length > 0) {
    const node = stack.pop() as ParsedNode;
    const from = node.position?.start.offset;
    const to = node.position?.end.offset;
    if (from !== undefined && to !== undefined) {
      const start = from + bom;
      const end = to + bom;
      if (inlineCodes && node.type === 'inlineCode') inlineCodes.set(rangeKey({ start, end }), String(node.value));
      // What a replaced range holds is not compared; its children lie in it too.
      if (node.type !== 'text' && (node.type === 'root' || !offsets.replaced(side, start, end))) out.push([node.type, start, end]);
    }
    const children = node.children;
    if (children) for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return out;
}

/** Whether the rewritten tree is the original one, moved. Returns the inline code of the rewritten body. */
function verifyTree(original: string, rewritten: string, offsets: Offsets): Map<string, string> {
  const inlineCodes = new Map<string, string>();
  const math = original.includes('$') || rewritten.includes('$');
  for (const profile of math ? (['core', 'katex'] as const) : (['core'] as const)) {
    const before = skeleton(original, profile, offsets, 'before');
    const after = skeleton(rewritten, profile, offsets, 'after', inlineCodes);
    if (before.length !== after.length) mismatch(before[0]?.[1]);
    for (let i = 0; i < before.length; i++) {
      const [type, start, end] = before[i];
      // The root ends where the body does, which a replacement at the end moves.
      const moved = type === 'root' ? [type, after[i][1], after[i][2]] : [type, offsets.forward(start), offsets.forward(end)];
      if (after[i][0] !== moved[0] || after[i][1] !== moved[1] || after[i][2] !== moved[2]) mismatch(start);
    }
  }
  return inlineCodes;
}

function verifyText(original: string, rewritten: BodyRewrite, offsets: Offsets): void {
  let at = 0;
  let newAt = 0;
  for (const m of offsets.moved) {
    if (original.slice(at, m.start) !== rewritten.body.slice(newAt, m.newStart)) mismatch(m.start);
    if (rewritten.body.slice(m.newStart, m.newEnd) !== m.after) mismatch(m.start);
    at = m.end;
    newAt = m.newEnd;
  }
  if (original.slice(at) !== rewritten.body.slice(newAt)) mismatch(at);
}

/** Code and tables sit where they were; the only new code is what an inert link became. */
function verifyStructure(original: string, rewritten: string, inventory: BodyRewriteInventory, result: BodyRewriteInventory, offsets: Offsets): void {
  const codes = (list: BodyRewriteInventory['codeRanges'], side: 'before' | 'after') =>
    list.filter(({ location }) => !offsets.replaced(side, location.start, location.end));
  const before = codes(inventory.codeRanges, 'before').map(({ kind, location }) => `${kind} ${rangeKey(offsets.location(location))}`);
  const after = codes(result.codeRanges, 'after').map(({ kind, location }) => `${kind} ${rangeKey(location)}`);
  if (before.join() !== after.join()) mismatch();

  // A body without `$` is only read as `core`, which stands for both.
  const read = (body: string, profile: string): string => (body.includes('$') ? profile : 'core');
  for (const profile of ['core', 'katex']) {
    const expected = inventory.tables.filter((table) => table.profile === read(original, profile));
    const actual = result.tables.filter((table) => table.profile === read(rewritten, profile));
    if (expected.length !== actual.length) mismatch();
    for (let i = 0; i < expected.length; i++) {
      const moved = expected[i].rows.map((row) => [offsets.location(row.location), ...row.cells.map((cell) => offsets.location(cell))].map(rangeKey).join());
      const found = actual[i].rows.map((row) => [row.location, ...row.cells].map(rangeKey).join());
      if (moved.join(';') !== found.join(';')) mismatch(expected[i].location.start);
    }
  }
}

function verifyDestinations(rewritten: BodyRewrite, result: BodyRewriteInventory): Map<string, BodyRewriteSite> {
  const expected = [...rewritten.destinations].sort((a, b) => a.location.start - b.location.start);
  if (result.sites.length !== expected.length) mismatch(expected[0]?.location.start);
  const useKeys = (uses: readonly BodyReferenceUse[]): string => uses.map((use) => `${use.kind} ${rangeKey(use.location)} ${use.identifier}`).join();
  const byStart = new Map<string, BodyRewriteSite>();
  for (let i = 0; i < expected.length; i++) {
    const want = expected[i];
    const site = result.sites[i];
    const { destination } = site;
    const same =
      destination.location.start === want.location.start &&
      (destination.location.end === want.location.end ||
        (destination.location.end < want.location.end && rewritten.body.slice(destination.location.end, want.location.end).trim() === '')) &&
      destination.kind === want.kind &&
      destination.address === want.address &&
      destination.destination.query === want.query &&
      destination.destination.fragment === want.fragment &&
      (destination.definitionUses ?? []).join() === want.definitionUses.join() &&
      useKeys(site.referenceUses) === useKeys(want.referenceUses);
    if (!same) mismatch(want.location.start, want.linkRef);
    byStart.set(String(want.location.start), site);
  }
  return byStart;
}

/**
 * What entries show, as runs of text between elements. `inert` holds the ascending ranges of links that became text:
 * what such a range holds is checked on its own, and an image that lost its address there counts as its alt, because
 * the page shows it as text that joins the text around it.
 */
function signature(entries: readonly BodyRenderedEntry[], inert: readonly { start: number; end: number }[]): string {
  const parts: Array<string | [string, string | null]> = [];
  for (const { tagName, text, alt, location } of entries) {
    const at = partitionPoint(inert, (range) => range.start <= location.start);
    const around = inert[at - 1];
    if (around && around.end > around.start && location.end <= around.end) continue;
    const lostAddress = tagName === 'img' && inert[at] !== undefined && inert[at].end < location.end;
    if (tagName !== null && !lostAddress) {
      parts.push([tagName, alt]);
      continue;
    }
    const shown = tagName === null ? text : (alt ?? '');
    const last = parts.length - 1;
    if (typeof parts[last] === 'string') parts[last] += shown;
    else if (shown !== '') parts.push(shown);
  }
  return JSON.stringify(parts);
}

function verifyDisplays(
  inventory: BodyRewriteInventory,
  rewritten: BodyRewrite,
  result: BodyRewriteInventory,
  sites: ReadonlyMap<string, BodyRewriteSite>,
  offsets: Offsets,
  inlineCodes: ReadonlyMap<string, string>,
): void {
  const before = new Shown(inventory.rendered);
  const after = new Shown(result.rendered);
  const destinations = new Map(rewritten.destinations.map((destination) => [destination.linkRef, destination]));
  const originalKinds = new Map<string, BodyDestinationKind>(inventory.sites.map((site) => [rangeKey(site.destination.location), site.destination.kind]));

  const inert = offsets.moved.filter((_moved, i) => !rewritten.replacements[i].linkRefs.some((ref) => destinations.has(ref)));
  const inertBefore = inert.map(({ start, end }) => ({ start, end }));
  const inertAfter = inert.map(({ newStart, newEnd }) => ({ start: newStart, end: newEnd }));

  // The elements that show a link which stays one: an inert part may sit inside them.
  const live = new Set<BodyRenderedEntry>();
  for (const { kind, location, referenceUses } of rewritten.destinations) {
    for (const shown of after.configurations.values()) {
      for (const range of kind === 'definition' ? referenceUses.map((use) => use.location) : [location]) {
        const element = linkElement(shown, kind, range);
        if (element) live.add(element);
      }
    }
  }

  for (const display of rewritten.displays) {
    const { location, linkRef } = display;
    const bad: () => never = () => mismatch(location.start, linkRef);
    if (display.removed) continue;

    if (display.inert) {
      const written = rewritten.body.slice(location.start, location.end);
      const frame = written.startsWith('<div>') || written.startsWith('<span>');
      if (written.startsWith('`') && inlineCodes.get(rangeKey(location)) !== display.label) bad();
      for (const shown of after.configurations.values()) {
        const elements = [
          ...(shown.byRange.get(rangeKey(location)) ?? []),
          ...(frame ? [] : ['a', 'img', 'iframe'].flatMap((tag) => Shown.containing(shown, tag, location) ?? [])),
        ];
        if (elements.some((element) => !live.has(element) && (element.href !== null || element.src !== null))) bad();
        if (frame && (Shown.textsWithin(shown, location) !== display.label || Shown.containing(shown, 'iframe', location))) bad();
      }
      continue;
    }

    const want = destinations.get(linkRef);
    if (!want) bad();
    if (display.identifier !== null) {
      const site = sites.get(String(want.location.start));
      if (!site || site.identifier !== display.identifier || site.title !== display.title) bad();
      continue;
    }

    // A use of a definition shows a link or an image; anything else shows as its own kind.
    const isUse = want.kind === 'definition';
    const old = offsets.back(location);
    const kind = isUse ? 'link' : want.kind;
    let matched = 0;
    for (const [configuration, shown] of after.configurations) {
      const element = linkElement(shown, kind, location);
      if (element) {
        matched += 1;
        if (display.label !== null && (element.tagName === 'img' ? element.alt : element.text) !== display.label) bad();
        if (element.title !== display.title) bad();
        const url = element.href ?? element.src;
        const wanted = extractAttachmentId(want.address);
        if (url !== null && extractAttachmentId(url) !== wanted) bad();
      }
      if (display.label !== null) continue;
      const originalShown = before.get(configuration);
      if (!old || !originalShown) bad();
      const originalKind = isUse ? 'link' : (originalKinds.get(rangeKey(old)) ?? kind);
      const originalElement = linkElement(originalShown, originalKind, old);
      const was = originalElement ? underLink(originalShown, originalElement) : [];
      const is = element ? underLink(shown, element) : [];
      // An image without an address was shown as its alt text alone.
      if (!originalElement && element?.tagName === 'img') {
        if (Shown.textsWithin(originalShown, old) !== element.alt) bad();
      } else if (signature(was, inertBefore) !== signature(is, inertAfter)) bad();
    }
    if (display.label !== null && matched === 0) bad();
  }
}

const HEADING_TAG_RE = /^h[1-6]$/;

/** Each heading's id per configuration, by the heading's start. */
function headingIds(rendered: readonly BodyRenderedEntry[]): Map<number, Map<string, string | null>> {
  const headings = new Map<number, Map<string, string | null>>();
  for (const entry of rendered) {
    if (entry.tagName === null || !HEADING_TAG_RE.test(entry.tagName)) continue;
    const { start } = entry.location;
    let ids = headings.get(start);
    if (!ids) {
      ids = new Map();
      headings.set(start, ids);
    }
    ids.set(entry.configuration, entry.headingId);
  }
  return headings;
}

/** The headings a reader can be sent to: the same id however the page is shown. */
function viewableAnchors(inventory: BodyRewriteInventory, result: BodyRewriteInventory, offsets: Offsets): ViewableHeadingAnchor[] {
  const configurations = new Set(result.rendered.map((entry) => entry.configuration)).size;
  const sourceIds = new Map<number, string>();
  for (const [start, ids] of headingIds(inventory.rendered)) {
    const id = [...ids.values()].find((value) => value !== null);
    if (id) sourceIds.set(offsets.forward(start), id);
  }
  const anchors: ViewableHeadingAnchor[] = [];
  for (const [start, ids] of [...headingIds(result.rendered)].sort(([a], [b]) => a - b)) {
    const [first] = ids.values();
    if (!first || ids.size !== configurations || [...ids.values()].some((id) => id !== first)) continue;
    if (isReservedChromeId(first) || safeDecodeFragment(encodeURIComponent(first)) !== first) continue;
    anchors.push({ id: first, sourceId: sourceIds.get(start) ?? null });
  }
  return anchors;
}

export function verifyBodyRewrite(original: string, inventory: BodyRewriteInventory, rewritten: BodyRewrite): readonly ViewableHeadingAnchor[] {
  const offsets = new Offsets(rewritten.replacements);

  if (rewritten.body === EMPTY_BODY_TEXT && apply(original, rewritten.replacements).trim() === '') {
    const definitions = new Set(inventory.sites.filter((site) => site.destination.kind === 'definition').map((site) => rangeKey(site.destination.location)));
    if (rewritten.replacements.some((r) => r.after !== '' || !definitions.has(rangeKey(r)))) mismatch();
    return [];
  }

  verifyText(original, rewritten, offsets);
  const result = enumerateBodyRewriteSites(rewritten.body);
  verifyStructure(original, rewritten.body, inventory, result, offsets);
  const sites = verifyDestinations(rewritten, result);
  const inlineCodes = verifyTree(original, rewritten.body, offsets);
  verifyDisplays(inventory, rewritten, result, sites, offsets, inlineCodes);
  return viewableAnchors(inventory, result, offsets);
}

// ---------------------------------------------------------------------------------------------
// Backlink candidates and metadata
// ---------------------------------------------------------------------------------------------

const END_TAG_RE = /<\/([A-Za-z][A-Za-z0-9-]*)\s*>/g;

/** The body as the backlink detector should read it: an HTML end tag is not a `<path>` link. */
const withoutEndTags = (body: string): string => body.replace(END_TAG_RE, (tag, name: string) => (KNOWN_HTML_ELEMENTS.has(name.toLowerCase()) ? ' ' : tag));

export function verifyPreparedDestinations(input: BodyPreparationInput, rewritten: BodyRewrite, meta: RevisionMetaShape): void {
  const links = new Map(input.links.map((link) => [link.record.ref, link]));
  const paths = new Set<string>();
  const usernames = new Set<string>();
  for (const destination of rewritten.destinations) {
    const target = links.get(destination.linkRef)?.target;
    if (destination.address.startsWith('#')) paths.add(input.pagePath);
    if (target?.kind === 'page') paths.add(target.path);
    else if (target?.kind === 'person') {
      if (destination.kind === 'mention') usernames.add(target.username);
      else paths.add(`/user/${target.username}`);
    } else if (target?.kind === 'attachment') paths.add(attachmentFileUrl(target.attachmentId));
  }

  if ((meta.wikiLinks?.length ?? 0) > 0 || (meta.rawSpaceLinks?.length ?? 0) > 0) mismatch();
  if ((meta.mentions ?? []).some((mention) => !usernames.has(mention.username))) mismatch();

  const text = withoutEndTags(rewritten.body);
  const searches = [
    searchLinkCandidates(text, input.backlinkOrigins, input.includeLoopback),
    ...input.targetOrigins
      .filter((origin) => !input.backlinkOrigins.includes(origin))
      .map((origin) => searchLinkCandidates(text, [origin], input.includeLoopback)),
  ];
  if (searches.some((search) => search.objectIds.length > 0)) mismatch();
  for (const path of [...searches.flatMap((search) => search.paths), ...decodeMetaLinkPaths(meta, input.pagePath)]) {
    if (path !== '' && !paths.has(path)) mismatch();
  }
}
