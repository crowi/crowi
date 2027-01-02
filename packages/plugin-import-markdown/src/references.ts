/**
 * The body side of the adapter: what each destination of a Markdown page points
 * at in the folder, the refusal of credentials in URLs, and the one rewrite a
 * linked image needs so that both of its destinations can be listed.
 */
import {
  type BodyDestination,
  createCrowiProfileProcessor,
  enumerateBodyDestinations,
  ImportBundleError,
  type ImportLimits,
  type LinkEvidence,
  type PageRecord,
  urlCarriesCredential,
} from '@crowi/import-contract';
import { escapeHtml } from '@crowi/plugin-api';

import { derivedRef, type FileEntry, fail, type Inventory } from './folder';

// --- credentials -------------------------------------------------------------

function assertNoCredentials(destinations: readonly BodyDestination[]): void {
  for (const { address } of destinations) {
    if (urlCarriesCredential(address)) throw fail('import.source.credential_in_content');
  }
}

// --- linked images -----------------------------------------------------------

interface Node {
  type: string;
  url?: string;
  title?: string | null;
  alt?: string | null;
  children?: Node[];
  position?: { start: { offset?: number }; end: { offset?: number } };
}

interface LinkedImage {
  start: number;
  end: number;
  html: string;
  link: BodyDestination;
  image: BodyDestination;
}

/** A line break or a pipe in a value would change the block or table structure around the element. */
const attribute = (name: string, value: string): string => ` ${name}="${escapeHtml(value).replace(/[\n\r|]/g, (c) => `&#${c.charCodeAt(0)};`)}"`;

/** The `[![alt](src)](href)` of the body whose two parts are both listed destinations. */
function findLinkedImages(rawBody: string, destinations: readonly BodyDestination[]): LinkedImage[] {
  const bom = rawBody.charCodeAt(0) === 0xfeff ? 1 : 0;
  const keyOf = (kind: string, start: number, end: number): string => `${kind} ${start} ${end}`;
  const byPlace = new Map(destinations.map((d) => [keyOf(d.kind, d.location.start, d.location.end), d]));
  const listed = (kind: 'link' | 'image', node: Node): BodyDestination | undefined => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return undefined;
    const place = byPlace.get(keyOf(kind, start + bom, end + bom));
    return place?.address === node.url ? place : undefined;
  };

  const found: LinkedImage[] = [];
  const pending = [createCrowiProfileProcessor('core').parse(rawBody) as unknown as Node];
  for (let node = pending.pop(); node; node = pending.pop()) {
    pending.push(...(node.children ?? []));
    if (node.type !== 'link' || node.children?.length !== 1 || node.children[0].type !== 'image') continue;
    const image = node.children[0];
    const link = listed('link', node);
    const source = listed('image', image);
    if (!link || !source) continue;
    const linkTitle = node.title ? attribute('title', node.title) : '';
    const imageTitle = image.title ? attribute('title', image.title) : '';
    found.push({
      start: link.location.start,
      end: link.location.end,
      html: `<a${attribute('href', link.address)}${linkTitle}><img${attribute('src', source.address)}${attribute('alt', image.alt ?? '')}${imageTitle}></a>`,
      link,
      image: source,
    });
  }
  return found.sort((a, b) => a.start - b.start);
}

/** The rewritten body must list the same destinations, the two of each linked image now as HTML. */
function assertSameDestinations(before: readonly BodyDestination[], after: readonly BodyDestination[], images: readonly LinkedImage[]): void {
  const links = new Set(images.map((i) => i.link));
  const sources = new Set(images.map((i) => i.image));
  const describe = (d: BodyDestination): string => {
    const asHtml = d.kind === 'html-link' || d.kind === 'html-image';
    return JSON.stringify([d.kind, d.address, asHtml ? null : d.expectedText, d.definitionUses ?? null]);
  };
  const expected = before.map((d) => {
    if (links.has(d)) return describe({ ...d, kind: 'html-link' });
    if (sources.has(d)) return describe({ ...d, kind: 'html-image' });
    return describe(d);
  });
  if (expected.length !== after.length || after.some((d, i) => describe(d) !== expected[i])) {
    throw new ImportBundleError('import.link.destination_mismatch');
  }
}

function assertNoOverlap(destinations: readonly BodyDestination[]): void {
  let end = 0;
  for (const { location } of destinations) {
    if (location.start < end) throw new ImportBundleError('import.link.overlap', { offset: location.start });
    end = location.end;
  }
}

export function prepareMarkdownBody(rawBody: string, limits: ImportLimits): { body: string; destinations: BodyDestination[]; convertedImageLinks: number } {
  const original = enumerateBodyDestinations(rawBody);
  assertNoCredentials(original);
  const overlapping = original.some((d, i) => i > 0 && d.location.start < original[i - 1].location.end);
  const images = overlapping ? findLinkedImages(rawBody, original) : [];
  if (images.length === 0) {
    assertNoOverlap(original);
    return { body: rawBody, destinations: original, convertedImageLinks: 0 };
  }

  let body = rawBody;
  for (let i = images.length - 1; i >= 0; i--) body = body.slice(0, images[i].start) + images[i].html + body.slice(images[i].end);
  if (Buffer.byteLength(body, 'utf8') > limits.bodyBytes) throw new ImportBundleError('import.bound.exceeded', { limit: limits.bodyBytes });
  const destinations = enumerateBodyDestinations(body);
  assertNoCredentials(destinations);
  assertNoOverlap(destinations);
  assertSameDestinations(original, destinations, images);
  return { body, destinations, convertedImageLinks: images.length };
}

// --- evidence ----------------------------------------------------------------

const DRIVE_PATH = /^[A-Za-z]:[\\/]/;
const ABSOLUTE_URL = /^[A-Za-z][A-Za-z0-9+.-]*:/;

/**
 * The inventory key a relative address names from `currentKey`, or `null`. The
 * result is only ever looked up in the inventory, never turned into a path.
 */
export function relativeKey(address: string, currentKey: string): string | null {
  const path = /^[^?#]*/.exec(address)?.[0] ?? '';
  if (path === '' || path.startsWith('/') || path.endsWith('/') || ABSOLUTE_URL.test(path)) return null;
  const segments = currentKey.split('/').slice(0, -1);
  let last = '';
  for (const written of path.split('/')) {
    try {
      last = decodeURIComponent(written);
    } catch {
      return null;
    }
    if (last === '' || /[\\/\0]/.test(last)) return null;
    if (last === '..') {
      if (segments.pop() === undefined) return null;
    } else if (last !== '.') segments.push(last);
  }
  // Ending in a dot segment names a directory.
  return last === '.' || last === '..' ? null : segments.join('/');
}

/**
 * The selected file a destination names, or `null`. A name written exactly wins;
 * otherwise the Unicode form may differ, if only one file then answers to it.
 */
export function targetFile(destination: BodyDestination, current: FileEntry, inventory: Inventory): FileEntry | null {
  if (destination.kind === 'wikilink' || destination.kind === 'mention') return null;
  const key = relativeKey(destination.address, current.key);
  if (key === null) return null;
  const exact = inventory.files.get(key);
  if (exact) return exact;
  // Both lookups count: a key written in NFC and a key NFC respells can both answer.
  const normalized = key.normalize('NFC');
  const written = inventory.files.get(normalized);
  const respelled = inventory.nfcKeys.get(normalized);
  if (respelled === null || (written && respelled)) return null;
  return written ?? respelled ?? null;
}

export function resolveFileEvidence(
  destination: BodyDestination,
  current: FileEntry,
  inventory: Inventory,
  pages: ReadonlyMap<string, PageRecord>,
  limits: ImportLimits,
): LinkEvidence {
  if (destination.kind === 'wikilink' || destination.kind === 'mention') return { type: 'unresolved', reason: 'unsupported' };
  if (ABSOLUTE_URL.test(destination.address) && !DRIVE_PATH.test(destination.address)) return { type: 'external' };
  const target = targetFile(destination, current, inventory);
  if (!target) return { type: 'source', candidates: [] };
  if (target.markdown) {
    const page = pages.get(target.key);
    return { type: 'source', candidates: page ? [page.ref] : [] };
  }
  // A definition nothing uses is never shown, so it does not bring its file along.
  if (destination.kind === 'definition' && !destination.definitionUses?.length) return { type: 'unresolved', reason: 'unsupported' };
  const page = pages.get(current.key);
  if (!page) throw fail('import.source.changed');
  return { type: 'source', candidates: [derivedRef('attachment', [page.ref, target.key], limits)] };
}
