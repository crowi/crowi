/**
 * Where an attachment may be fetched from, the download itself, and the secrets that must not reach a bundle. The only
 * requests without the credentials are those to a host that passed `classifyDownloadLocation`.
 */
import {
  type BlobDescriptor,
  type ImportBlobInput,
  type ImportLimits,
  type ImportSink,
  ImportSourceFailureError,
  indexEntryCharge,
  type SourceFile,
  SourceHttpError,
  urlCarriesCredential,
} from '@crowi/import-contract';

import type { RetainedBudget } from './budget';
import { type AttachmentMeta, asSourceFailure, type ConfluenceClient } from './client';
import { CONFLUENCE_REQUESTS } from './observation';

export type LocationReject =
  | 'location.scheme'
  | 'location.userinfo'
  | 'location.port'
  | 'location.host:ip'
  | 'location.host:tenant'
  | 'location.host:other'
  | 'location.path:site';

export type Destination = { type: 'site' } | { type: 'media' } | { type: 'atlassian' } | { type: 'reject'; field: LocationReject };

const MEDIA_HOST = 'api.media.atlassian.com';
const ATLASSIAN_SUFFIXES = ['.atlassian.com', '.atl-paas.net'];
const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

const reject = (field: LocationReject): Destination => ({ type: 'reject', field });

/** Which of the allowed places a redirect target is, judged in this order. */
export function classifyDownloadLocation(location: URL, site: string, pageId: string, filename: string): Destination {
  if (location.protocol !== 'https:') return reject('location.scheme');
  if (location.username !== '' || location.password !== '') return reject('location.userinfo');
  if (location.port !== '') return reject('location.port');
  if (location.origin === site) {
    const prefix = `/wiki/download/attachments/${encodeURIComponent(pageId)}/`;
    const rest = location.pathname.startsWith(prefix) ? location.pathname.slice(prefix.length) : null;
    if (rest !== null && rest !== '' && !rest.includes('/')) {
      try {
        if (decodeURIComponent(rest) === filename) return { type: 'site' };
      } catch {
        // Not a name that can be read.
      }
    }
    return reject('location.path:site');
  }
  const host = location.hostname;
  if (host.startsWith('[') || IPV4.test(host)) return reject('location.host:ip');
  if (host === MEDIA_HOST) return { type: 'media' };
  if (ATLASSIAN_SUFFIXES.some((suffix) => host.endsWith(suffix))) return { type: 'atlassian' };
  if (host.endsWith('.atlassian.net')) return reject('location.host:tenant');
  return reject('location.host:other');
}

const SIGNATURE_MIN = 8;
const decodedValue = (raw: string): string => {
  try {
    return decodeURIComponent(raw.replace(/\+/g, ' '));
  } catch {
    return raw;
  }
};

/** The credentials of this run that no record and no blob may hold. */
export class KnownSecrets {
  private readonly values = new Set<string>();

  constructor(private readonly budget: RetainedBudget) {}

  add(value: string): void {
    if (value === '' || this.values.has(value)) return;
    this.budget.chargePersistent(indexEntryCharge(value));
    this.values.add(value);
  }

  /** The values of the authentication parameters of a signed URL, as written, decoded and URI encoded. */
  addSigned(url: URL): void {
    for (const pair of url.search.slice(1).split('&')) {
      const at = pair.indexOf('=');
      if (at < 0) continue;
      const name = decodedValue(pair.slice(0, at));
      if (!urlCarriesCredential(`https://signed.invalid/?${encodeURIComponent(name)}=1`, ['jwt'])) continue;
      const raw = pair.slice(at + 1);
      const value = decodedValue(raw);
      if (value.length < SIGNATURE_MIN) continue;
      for (const spelling of [raw, value, encodeURIComponent(value)]) this.add(spelling);
    }
  }

  holds(text: string): boolean {
    for (const value of this.values) if (text.includes(value)) return true;
    return false;
  }

  /** Looks through the bytes, across chunk boundaries, before the sink sees them. */
  async *guard(chunks: ImportBlobInput): AsyncGenerator<Uint8Array> {
    let needles: Buffer[] = [];
    let known = -1;
    let overlap = 0;
    let tail = Buffer.alloc(0);
    for await (const chunk of chunks) {
      if (known !== this.values.size) {
        needles = [...this.values].map((value) => Buffer.from(value, 'utf8'));
        known = this.values.size;
        overlap = needles.reduce((longest, needle) => Math.max(longest, needle.length - 1), 0);
      }
      const scanned = Buffer.concat([tail, chunk]);
      if (needles.some((needle) => scanned.includes(needle))) throw new ImportSourceFailureError('import.source.credential_in_content');
      tail = Buffer.from(scanned.subarray(Math.max(0, scanned.length - overlap)));
      yield chunk;
    }
  }
}

/** Fails when any string or key of `value` holds a secret. */
export function validateKnownSecrets(value: unknown, secrets: KnownSecrets): void {
  if (typeof value === 'string') {
    if (secrets.holds(value)) throw new ImportSourceFailureError('import.source.credential_in_content');
  } else if (Array.isArray(value)) {
    for (const item of value) validateKnownSecrets(item, secrets);
  } else if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      validateKnownSecrets(key, secrets);
      validateKnownSecrets(item, secrets);
    }
  }
}

/** The redirect of a download, whose 403 or 404 means the attachment is gone or not shown to this account. */
export async function downloadLocation(client: ConfluenceClient, attachment: AttachmentMeta, secrets: KnownSecrets): Promise<URL> {
  const location = await client.attachmentLocation(attachment.pageId, attachment.id, attachment.version);
  secrets.addSigned(location);
  return location;
}

export interface DownloadContext {
  client: ConfluenceClient;
  secrets: KnownSecrets;
  sink: ImportSink;
  limits: ImportLimits;
}

function refuse(context: DownloadContext, request: string, field: LocationReject): never {
  context.client.shape(request, field, 'format', '');
  throw new ImportSourceFailureError('import.source.read_failed');
}

/** One attempt: the file the download leads to, or `null` when a signed URL was refused and may be renewed. */
async function openDownload(context: DownloadContext, attachment: AttachmentMeta, renew: boolean): Promise<SourceFile | null> {
  const { client, secrets, limits } = context;
  const sizes = { maxBytes: limits.blobBytes, expectedBytes: attachment.fileSize };
  let location: URL;
  try {
    location = await downloadLocation(client, attachment, secrets);
  } catch (error) {
    return asSourceFailure(error, 'import.source.changed');
  }
  let request: string = CONFLUENCE_REQUESTS.attachmentsDownload;
  let destination = classifyDownloadLocation(location, client.site, attachment.pageId, attachment.filename);
  if (destination.type === 'site') {
    let result: Awaited<ReturnType<ConfluenceClient['siteAttachmentLocation']>>;
    try {
      result = await client.siteAttachmentLocation(location, sizes);
    } catch (error) {
      return asSourceFailure(error, 'import.source.changed');
    }
    if (result.kind === 'file') return result.file;
    location = result.location;
    secrets.addSigned(location);
    request = CONFLUENCE_REQUESTS.attachmentsDownloadSite;
    destination = classifyDownloadLocation(location, client.site, attachment.pageId, attachment.filename);
    // The site is asked once: a second redirect to it is not followed.
    if (destination.type === 'site') return refuse(context, request, 'location.path:site');
  }
  if (destination.type === 'reject') return refuse(context, request, destination.field);
  const label = destination.type === 'media' ? CONFLUENCE_REQUESTS.fileMedia : CONFLUENCE_REQUESTS.fileAtlassian;
  try {
    return await client.openFile(location, { label, ...sizes });
  } catch (error) {
    if (renew && error instanceof SourceHttpError && (error.status === 401 || error.status === 403)) return null;
    return asSourceFailure(error);
  }
}

/** Streams one attachment into the sink in bounded chunks. */
export async function downloadAttachment(context: DownloadContext, attachment: AttachmentMeta): Promise<BlobDescriptor> {
  // A refused signed URL is taken as expired and asked for once more, before any byte is read.
  const file = (await openDownload(context, attachment, true)) ?? ((await openDownload(context, attachment, false)) as SourceFile);
  const { ioChunkBytes } = context.limits;
  try {
    return await context.sink.blob(
      (async function* bytes() {
        for await (const chunk of file.bytes()) {
          for (let offset = 0; offset < chunk.byteLength; offset += ioChunkBytes) yield chunk.subarray(offset, offset + ioChunkBytes);
        }
      })(),
    );
  } finally {
    await file.cancel();
  }
}
