/**
 * What is taken out of the source before it is converted (URLs that carry credentials, files that cannot be shown to be
 * Notion's own), and the download of Notion's files. A signed URL is used for one request and written nowhere.
 */
import {
  credentialUrlRanges,
  decodeBundleRef,
  type ImportSourceFailureCode,
  ImportSourceFailureError,
  normalizeSourceText,
  SourceHttpError,
  urlCarriesCredential,
} from '@crowi/import-contract';

import { fileSlotDigest } from './blocks';
import type { Json, NotionClient } from './client';
import { readProperties } from './indexer';
import type { PropertyValue } from './properties';
import { CREDENTIAL_NOTICE, redactText } from './text';
import type { FileSlot, HostedFilePolicy, NotionBlock } from './types';

const HOST_SUFFIXES = ['.amazonaws.com', '.notion-static.com', '.notionusercontent.com', '.notion.com', '.notion.so'];
const FILE_BLOCKS: ReadonlySet<string> = new Set(['image', 'file', 'pdf', 'video', 'audio']);
const LINK_BLOCKS: ReadonlySet<string> = new Set(['bookmark', 'embed', 'link_preview']);

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Object.prototype;

const fail = (code: ImportSourceFailureCode): ImportSourceFailureError => new ImportSourceFailureError(code);

/** Whether the address is one a file of Notion is downloaded from. */
function isNotionFileUrl(address: string): boolean {
  const url = URL.parse(address);
  if (url === null || url.protocol !== 'https:' || url.port !== '' || url.username !== '' || url.password !== '') return false;
  return HOST_SUFFIXES.some((suffix) => url.hostname.endsWith(suffix));
}

/** The host of an address for a message; nothing else of it. */
const hostOf = (address: string): string => URL.parse(address)?.hostname || 'unknown';

export const hostedFilePolicy: HostedFilePolicy = {
  // An uploaded file behind an embed cannot be told from a website that needs a signature, so none is downloaded.
  isHostedFileUrl: () => false,
  filenameFromUrl: (address) => {
    const segment = URL.parse(address)?.pathname.split('/').pop();
    if (!segment) return null;
    try {
      return redactText(decodeURIComponent(segment));
    } catch {
      return null;
    }
  },
};

export interface Redacted<T> {
  value: T;
  removed: boolean;
}

// --- URLs that carry credentials ---------------------------------------------

const isRichText = (value: readonly unknown[]): value is Json[] =>
  value.length > 0 && value.every((item) => isObject(item) && typeof item.plain_text === 'string');

const carries = (value: unknown): value is string => typeof value === 'string' && urlCarriesCredential(value);

/** One item without the links that carry credentials. */
function withoutLinks(item: Json, flag: { removed: boolean }): Json {
  const copy: Json = { ...item };
  if (carries(copy.href)) {
    copy.href = null;
    flag.removed = true;
  }
  if (isObject(copy.text) && isObject(copy.text.link) && carries(copy.text.link.url)) {
    copy.text = { ...copy.text, link: null };
    copy.href = null;
    flag.removed = true;
  }
  if (isObject(copy.mention)) {
    const { type } = copy.mention;
    const target = typeof type === 'string' ? copy.mention[type] : undefined;
    const link = isObject(target) ? (type === 'link_mention' ? target.href : type === 'link_preview' ? target.url : undefined) : undefined;
    if (carries(link)) {
      const label = isObject(target) && typeof target.title === 'string' && target.title !== '' ? target.title : (copy.plain_text as string);
      flag.removed = true;
      return { type: 'text', plain_text: label, annotations: copy.annotations, href: null, text: { content: label, link: null } };
    }
  }
  return copy;
}

/** The text of a rich text array with each credential URL replaced, also one split over several items. */
function redactRichText(items: readonly Json[], flag: { removed: boolean }): unknown[] {
  const copies = items.map((item) => withoutLinks(item, flag));
  const whole = copies.map((item) => item.plain_text as string).join('');
  const clean = redactText(whole);
  if (clean === whole) return copies.map((item) => redactStrings(item, flag));
  flag.removed = true;
  const ranges = credentialUrlRanges(whole);
  let offset = 0;
  return copies.map((item) => {
    const text = item.plain_text as string;
    const start = offset;
    const end = start + text.length;
    offset = end;
    let next = '';
    let at = start;
    for (const { from, to } of ranges) {
      if (to <= start || from >= end) continue;
      if (from > at) next += whole.slice(at, from);
      // The notice goes where the URL starts.
      if (from >= start) next += CREDENTIAL_NOTICE;
      at = Math.min(to, end);
    }
    next += whole.slice(at, end);
    const replaced: Json = { ...item, plain_text: next };
    if (isObject(item.text)) replaced.text = { ...item.text, content: next };
    return redactStrings(replaced, flag);
  });
}

/** Every other string of a value; the file object of a hosted file is left alone, as it is written nowhere. */
function redactStrings(value: unknown, flag: { removed: boolean }): unknown {
  if (typeof value === 'string') {
    const clean = redactText(value);
    if (clean !== value) flag.removed = true;
    return clean;
  }
  if (Array.isArray(value)) {
    return isRichText(value) ? redactRichText(value, flag) : value.map((item) => redactStrings(item, flag));
  }
  if (!isObject(value)) return value;
  const hosted = value.type === 'file' && isObject(value.file);
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, hosted && key === 'file' ? item : redactStrings(item, flag)]));
}

export function redactCredentialUrls<T>(value: T): Redacted<T> {
  const flag = { removed: false };
  return { value: redactStrings(value, flag) as T, removed: flag.removed };
}

// --- blocks and property values -----------------------------------------------

/** The readable caption of a block that is replaced. */
const captionOf = (payload: Json): unknown[] => (Array.isArray(payload.caption) ? payload.caption : []);

/** A block shown as an unsupported one, under a name of this package. */
export function noticeBlock(block: Pick<NotionBlock, 'id' | 'created_by' | 'last_edited_time'>, name: string, caption: unknown[] = []): NotionBlock {
  return {
    id: block.id,
    type: 'unsupported',
    ...(block.created_by !== undefined && { created_by: block.created_by }),
    ...(block.last_edited_time !== undefined && { last_edited_time: block.last_edited_time }),
    unsupported: { block_type: name, rich_text: caption },
  };
}

export interface RedactedBlock extends Redacted<NotionBlock> {
  /** The link of the block carried credentials, so the block is shown as a notice. */
  signed: boolean;
}

export function redactBlock(block: NotionBlock): RedactedBlock {
  const payload = block[block.type];
  if (!isObject(payload)) return { value: block, removed: false, signed: false };
  const link = LINK_BLOCKS.has(block.type)
    ? payload.url
    : FILE_BLOCKS.has(block.type) && payload.type === 'external' && isObject(payload.external)
      ? payload.external.url
      : undefined;
  if (carries(link)) {
    const caption = redactCredentialUrls(captionOf(payload)).value;
    return { value: noticeBlock(block, 'signed_url', caption), removed: true, signed: true };
  }
  const clean = redactCredentialUrls(payload);
  return { value: { ...block, [block.type]: clean.value }, removed: clean.removed, signed: false };
}

const noticeText = (content: string) => [{ type: 'text', plain_text: content, text: { content, link: null } }];

function redactFileItem(item: unknown, flag: { removed: boolean }): unknown {
  if (isObject(item) && item.type === 'external' && isObject(item.external) && carries(item.external.url)) {
    flag.removed = true;
    return { name: typeof item.name === 'string' ? redactText(item.name) : null, type: 'signed_url' };
  }
  return redactStrings(item, flag);
}

function redactValue(value: unknown, flag: { removed: boolean }): unknown {
  if (!isObject(value)) return redactStrings(value, flag);
  if (value.type === 'url' && carries(value.url)) {
    flag.removed = true;
    return { ...(value.id !== undefined && { id: value.id }), type: 'rich_text', rich_text: noticeText(CREDENTIAL_NOTICE) };
  }
  if (value.type === 'files' && Array.isArray(value.files)) return { ...value, files: value.files.map((item) => redactFileItem(item, flag)) };
  if (value.type === 'rollup' && isObject(value.rollup) && Array.isArray(value.rollup.array)) {
    return { ...value, rollup: { ...value.rollup, array: value.rollup.array.map((item) => redactValue(item, flag)) } };
  }
  return redactStrings(value, flag);
}

export function redactProperty(value: PropertyValue): Redacted<PropertyValue> {
  const flag = { removed: false };
  return { value: redactValue(value, flag) as PropertyValue, removed: flag.removed };
}

export interface Unverified<T> {
  value: T;
  /** The hosts of the files that are not downloaded. */
  hosts: string[];
}

/** A file block whose address cannot be shown to be Notion's, shown as a notice instead. */
export function replaceUnverifiedBlockFile(block: NotionBlock): Unverified<NotionBlock> {
  const payload = block[block.type];
  if (!FILE_BLOCKS.has(block.type) || !isObject(payload) || payload.type !== 'file' || !isObject(payload.file)) return { value: block, hosts: [] };
  const { url } = payload.file;
  if (typeof url !== 'string' || isNotionFileUrl(url)) return { value: block, hosts: [] };
  return { value: noticeBlock(block, 'file_host_unverified', captionOf(payload)), hosts: [hostOf(url)] };
}

/** The files of a property value that are not downloaded, each with the slot it has among all files of the value. */
export function replaceUnverifiedFiles(value: PropertyValue): { value: PropertyValue; unverified: { slot: number; host: string }[] } {
  const unverified: { slot: number; host: string }[] = [];
  let next = 0;
  const items = (list: readonly unknown[]): unknown[] =>
    list.map((item) => {
      const slot = next++;
      if (!isObject(item) || item.type !== 'file' || !isObject(item.file)) return item;
      const { url } = item.file;
      if (typeof url !== 'string' || isNotionFileUrl(url)) return item;
      unverified.push({ slot, host: hostOf(url) });
      return { name: typeof item.name === 'string' ? item.name : null, type: 'file_host_unverified' };
    });
  const replace = (property: unknown): unknown => {
    if (!isObject(property)) return property;
    if (property.type === 'files' && Array.isArray(property.files)) return { ...property, files: items(property.files) };
    if (property.type === 'rollup' && isObject(property.rollup) && Array.isArray(property.rollup.array)) {
      return { ...property, rollup: { ...property.rollup, array: property.rollup.array.map(replace) } };
    }
    return property;
  };
  return { value: replace(value) as PropertyValue, unverified };
}

// --- download -------------------------------------------------------------------

export type HostedDownload = { kind: 'oversized'; bytes: number } | { kind: 'stream'; bytes: AsyncIterable<Uint8Array>; cancel(): Promise<void> };

const text = (value: unknown): string | null => (value === null || value === undefined ? null : normalizeSourceText(String(value)).text);

/** The file items of a property in the order their slots are numbered. */
function fileItems(value: unknown): unknown[] {
  if (!isObject(value)) return [];
  if (value.type === 'files' && Array.isArray(value.files)) return value.files;
  if (value.type === 'rollup' && isObject(value.rollup) && Array.isArray(value.rollup.array)) return value.rollup.array.flatMap(fileItems);
  return [];
}

async function blockFileUrl(client: NotionClient, slot: FileSlot, blockId: string): Promise<string> {
  const block = redactBlock((await client.block(blockId)) as unknown as NotionBlock).value;
  const payload = block[block.type];
  if (block.type !== slot.kind || !isObject(payload) || payload.type !== 'file' || !isObject(payload.file)) throw fail('import.source.changed');
  const caption = Array.isArray(payload.caption) ? payload.caption.map((item) => (isObject(item) ? (text(item.plain_text) ?? '') : '')).join('') : '';
  const digest = fileSlotDigest(slot.kind, text(payload.name), caption, text(block.last_edited_time));
  const { url } = payload.file;
  if (digest !== slot.metadataDigest || typeof url !== 'string') throw fail('import.source.changed');
  return url;
}

async function propertyFileUrl(client: NotionClient, slot: FileSlot, propertyId: string): Promise<string> {
  const pageId = decodeBundleRef(slot.ownerPage).sourceId;
  const page = await client.page(pageId);
  const properties = client.asObject('pages.get', 'properties', page.properties);
  const entry = Object.entries(properties).find(([, property]) => isObject(property) && property.id === propertyId);
  if (!entry) throw fail('import.source.changed');
  const { raw } = await readProperties(client, pageId, Object.fromEntries([entry]));
  const value = raw.get(propertyId);
  const item = value ? fileItems(redactProperty(value).value)[slot.slot] : undefined;
  if (!isObject(item) || item.type !== 'file' || !isObject(item.file)) throw fail('import.source.changed');
  const { url } = item.file;
  if (fileSlotDigest(slot.kind, text(item.name), '', null) !== slot.metadataDigest || typeof url !== 'string') throw fail('import.source.changed');
  return url;
}

/**
 * Downloads the file of a slot from an address read just before: the addresses expire, so none is kept from the walk.
 * `remember` is told each address, so that it can be kept out of everything that is written.
 */
export async function downloadHostedFile(client: NotionClient, slot: FileSlot, remember: (url: string) => void): Promise<HostedDownload> {
  let first: string | null = null;
  for (let attempt = 0; ; attempt++) {
    const address = slot.blockId !== null ? await blockFileUrl(client, slot, slot.blockId) : await propertyFileUrl(client, slot, slot.propertyId as string);
    remember(address);
    if (!isNotionFileUrl(address)) throw fail('import.source.changed');
    const url = new URL(address);
    const identity = `${url.host}${url.pathname}`;
    if (first !== null && identity !== first) throw fail('import.source.changed');
    first = identity;
    let file: Awaited<ReturnType<NotionClient['openFile']>>;
    try {
      file = await client.openFile(url);
    } catch (error) {
      if (attempt === 0 && error instanceof SourceHttpError && (error.status === 401 || error.status === 403)) continue;
      throw error;
    }
    if (file.contentLength !== null && file.contentLength > client.limits.blobBytes) {
      await file.cancel();
      return { kind: 'oversized', bytes: file.contentLength };
    }
    return { kind: 'stream', bytes: file.bytes(), cancel: () => file.cancel() };
  }
}
