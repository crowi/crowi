/** What a storage reference points at: the addresses this package writes and what they are evidence of. */
import {
  type BodyDestination,
  type BundleRef,
  encodeBundleRef,
  ImportSourceFailureError,
  type LinkEvidence,
  type LinkedBody,
  type LinkSourceRef,
  linkBodyDestinations,
  normalizeSourceText,
  type RevisionRecord,
  startsWithScheme,
  type WrittenLink,
} from '@crowi/import-contract';

import type { AttachmentTarget, PageTarget } from './types';

/** An index over the selection, made by `createReferenceContext`. `site` is an https origin. */
export interface ReferenceContext {
  readonly site: string;
  /** `spaceKey\0title` to page ids. */
  readonly pagesByTitle: ReadonlyMap<string, readonly string[]>;
  readonly pageIds: ReadonlySet<string>;
  /** Page id to the key of its space. */
  readonly spaceKeys: ReadonlyMap<string, string>;
  /** `pageId\0filename` to attachments. */
  readonly attachmentsByName: ReadonlyMap<string, readonly AttachmentTarget[]>;
  readonly attachmentsByPage: ReadonlyMap<string, readonly AttachmentTarget[]>;
  /** Account id to display name. */
  readonly people: ReadonlyMap<string, string>;
}

/** A source string as one line, the form in which names are written and compared. */
export const oneLine = (text: string): string => normalizeSourceText(text).text.replace(/\n/g, ' ');

export const pct = (value: string): string => encodeURIComponent(value);

export const titleKey = (spaceKey: string, title: string): string => `${spaceKey}\0${title}`;
export const fileKey = (pageId: string, filename: string): string => `${pageId}\0${filename}`;

function push<T>(map: Map<string, T[]>, key: string, value: T): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

export function createReferenceContext(input: {
  site: string;
  pages: readonly PageTarget[];
  attachments: readonly AttachmentTarget[];
  people: ReadonlyMap<string, string>;
}): ReferenceContext {
  const site = URL.canParse(input.site) ? new URL(input.site) : null;
  if (site?.protocol !== 'https:') throw new ImportSourceFailureError('import.source.invalid_selection');
  const pagesByTitle = new Map<string, string[]>();
  const pageIds = new Set<string>();
  const spaceKeys = new Map<string, string>();
  for (const page of input.pages) {
    pageIds.add(page.id);
    spaceKeys.set(page.id, oneLine(page.spaceKey));
    push(pagesByTitle, titleKey(oneLine(page.spaceKey), oneLine(page.title)), page.id);
  }
  const attachmentsByName = new Map<string, AttachmentTarget[]>();
  const attachmentsByPage = new Map<string, AttachmentTarget[]>();
  for (const attachment of input.attachments) {
    const named = { ...attachment, filename: oneLine(attachment.filename) };
    push(attachmentsByName, fileKey(named.pageId, named.filename), named);
    push(attachmentsByPage, named.pageId, named);
  }
  const people = new Map([...input.people].map(([id, name]) => [id, oneLine(name)]));
  return { site: site.origin, pagesByTitle, pageIds, spaceKeys, attachmentsByName, attachmentsByPage, people };
}

export function attachmentRef(id: string, version: number): BundleRef<'attachment'> {
  return encodeBundleRef('attachment', `${id}:v${version}`);
}

const source = (...candidates: LinkSourceRef[]): LinkEvidence => ({ type: 'source', candidates });
const unsupported: LinkEvidence = { type: 'unresolved', reason: 'unsupported' };

function decoded(parts: readonly string[]): string[] | null {
  try {
    return parts.map(decodeURIComponent);
  } catch {
    return null;
  }
}

const published = (attachments: readonly AttachmentTarget[]) =>
  attachments.filter((item) => item.unpublished === undefined).map((item) => attachmentRef(item.id, item.version));

/** A URL of this site, written in full or as a `/wiki/` path, or `null`. */
function localUrl(address: string, context: ReferenceContext): URL | null {
  const rooted = address.startsWith('/wiki/');
  if (!rooted && !/^https?:\/\//i.test(address)) return null;
  const url = URL.parse(address, rooted ? context.site : undefined);
  return url && url.origin === context.site ? url : null;
}

/**
 * The attachments a download URL of this site names, by the page and the file name (and the version when the URL gives
 * one, which has to be the current one); `null` when the address is no download URL.
 */
export function downloadTargets(address: string, context: ReferenceContext): readonly AttachmentTarget[] | null {
  const url = localUrl(address, context);
  const match = url && /^\/wiki\/download\/attachments\/([^/]+)\/([^/]+)$/.exec(url.pathname);
  if (!url || !match) return null;
  const parts = decoded([match[1], match[2]]);
  if (!parts || url.hash !== '') return [];
  const versions = url.searchParams.getAll('version');
  return (context.attachmentsByName.get(fileKey(parts[0], oneLine(parts[1]))) ?? []).filter(
    (item) => versions.length === 0 || (versions.length === 1 && versions[0] === String(item.version)),
  );
}

/** The page a page URL of this site names; `undefined` when it names none that is selected. */
function pageTarget(url: URL, context: ReferenceContext): string | undefined {
  const written = /^\/wiki\/spaces\/([^/]+)\/pages\/([1-9]\d*)(?:\/[^/]*)?$/.exec(url.pathname);
  if (written) {
    const key = decoded([written[1]])?.[0];
    return key !== undefined && context.spaceKeys.get(written[2]) === key ? written[2] : undefined;
  }
  if (url.pathname !== '/wiki/pages/viewpage.action') return undefined;
  const ids = url.searchParams.getAll('pageId');
  return ids.length === 1 && context.pageIds.has(ids[0]) ? ids[0] : undefined;
}

/** The evidence of one of the addresses this package writes for a reference without a URL. */
function internalEvidence(address: string, context: ReferenceContext): LinkEvidence {
  // A heading of the target cannot be shown to match the anchor of the source.
  if (address.includes('#')) return unsupported;
  const colon = address.indexOf(':');
  const kind = address.slice(0, colon);
  const rest = address.slice(colon + 1);
  const parts = decoded(rest.split('/'));
  if (kind === 'confluence-attachment-unsupported') return unsupported;
  if (kind === 'confluence-unsupported') return rest === 'user' ? source() : unsupported;
  if (!parts) return source();
  const [first, second] = parts;
  if (kind === 'confluence-title' && parts.length === 2) {
    return source(...(context.pagesByTitle.get(titleKey(first, second)) ?? []).map((id) => encodeBundleRef('page', id)));
  }
  if (kind === 'confluence-page' && parts.length === 1) return context.pageIds.has(first) ? source(encodeBundleRef('page', first)) : source();
  if (kind === 'confluence-user' && parts.length === 1) return context.people.has(first) ? source(encodeBundleRef('person', first)) : source();
  if (kind === 'confluence-attachment' && parts.length === 2) {
    return source(...published(context.attachmentsByName.get(fileKey(first, second)) ?? []));
  }
  return source();
}

export function resolveConfluenceEvidence(destination: BodyDestination, context: ReferenceContext): LinkEvidence {
  const { address, kind, definitionUses } = destination;
  if (startsWithScheme(address, 'confluence-')) return internalEvidence(address, context);
  const image = kind === 'image' || kind === 'html-image' || definitionUses?.includes('image');
  const download = downloadTargets(address, context);
  if (download) return source(...published(download));
  // Only an attachment can be what an image shows.
  if (image) return source();
  const local = localUrl(address, context);
  if (local) {
    const page = pageTarget(local, context);
    if (page === undefined) return source();
    // A heading of the target cannot be shown to match the anchor of the source.
    return local.hash === '' ? source(encodeBundleRef('page', page)) : unsupported;
  }
  if (/^https?:\/\//i.test(address)) {
    if (!URL.canParse(address)) return source();
    return new URL(address).origin === context.site ? source() : { type: 'external' };
  }
  return /^(?:mailto|tel):/i.test(address) ? { type: 'external' } : source();
}

export function linkBody(revision: RevisionRecord, written: readonly WrittenLink[], context: ReferenceContext): LinkedBody {
  return linkBodyDestinations(revision, written, (destination) => resolveConfluenceEvidence(destination, context));
}
