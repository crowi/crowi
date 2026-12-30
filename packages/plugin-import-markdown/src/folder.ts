/**
 * The folder side of the adapter: the selection, a fixed inventory of what is
 * in the folder, bounded stable reads of its files, and the page graph.
 *
 * Every read is assembled from a key the inventory holds, so no link in a page
 * body can reach outside the folder.
 */
import { createHash } from 'node:crypto';
import { type BigIntStats, constants } from 'node:fs';
import { access, type FileHandle, lstat, open, opendir, realpath } from 'node:fs/promises';
import { dirname, join, posix, resolve, sep } from 'node:path';

import {
  canonicalJson,
  encodeBundleRef,
  IMPORT_LIMITS,
  ImportBundleError,
  type ImportLimits,
  type ImportSourceFailureCode,
  ImportSourceFailureError,
  type JsonValue,
  type PageRecord,
  type RefKind,
  sha256Hex,
} from '@crowi/import-contract';
import type { ImportInputRef } from '@crowi/plugin-api';

export type MarkdownSelection = { instance: string; dataset: string; include?: string[]; exclude?: string[] };

export type FileStamp = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint };
export type FileEntry = { key: string; stamp: FileStamp; markdown: boolean };
export type Inventory = {
  root: string;
  files: ReadonlyMap<string, FileEntry>;
  directories: ReadonlyMap<string, FileStamp>;
  excludedKeys: readonly string[];
  /** From `buildNfcIndex`; `null` where several keys share one NFC form. */
  nfcKeys: ReadonlyMap<string, FileEntry | null>;
};
type Listing = Omit<Inventory, 'nfcKeys'>;
export type PageIndex = { pages: ReadonlyMap<string, PageRecord>; indexWins: ReadonlySet<string> };

export const fail = (code: ImportSourceFailureCode): ImportSourceFailureError => new ImportSourceFailureError(code);

const boundExceeded = (limit: number) => new ImportBundleError('import.bound.exceeded', { limit });

/**
 * What the run keeps in memory about the folder, charged before it is kept:
 * twice the UTF-8 bytes of the strings, plus 128 bytes per entry.
 */
export class IndexAccount {
  private held = 0;

  constructor(private readonly limit: number) {}

  get used(): number {
    return this.held;
  }

  charge(...strings: string[]): void {
    const bytes = strings.reduce((sum, text) => sum + 2 * Buffer.byteLength(text, 'utf8'), 128);
    if (this.held + bytes > this.limit) throw boundExceeded(this.limit);
    this.held += bytes;
  }

  /** Gives back what a temporary index charged, down to `mark`. */
  releaseTo(mark: number): void {
    this.held = mark;
  }
}

const accounts = new WeakMap<Inventory, IndexAccount>();

export function accountOf(inventory: Inventory): IndexAccount {
  const account = accounts.get(inventory);
  if (!account) throw new Error('The inventory was not made by scanFolder.');
  return account;
}

// --- selection ---------------------------------------------------------------

const SELECTION_KEYS = ['instance', 'dataset', 'include', 'exclude'];
const CONTROL_OR_LONE_SURROGATE = /[\p{Cc}\p{Cs}]/u;

function isStableName(value: unknown, limit: number): value is string {
  return (
    typeof value === 'string' && value !== '' && value.trim() === value && !CONTROL_OR_LONE_SURROGATE.test(value) && Buffer.byteLength(value, 'utf8') <= limit
  );
}

/** Only `*`, `**` and `?` over relative POSIX segments; anything another glob dialect would read is refused. */
function isAllowedGlob(pattern: unknown): pattern is string {
  if (typeof pattern !== 'string' || pattern === '' || CONTROL_OR_LONE_SURROGATE.test(pattern)) return false;
  if (/[[\]{}\\]/.test(pattern) || /[?*+@!]\(/.test(pattern) || pattern.startsWith('!') || pattern.startsWith('#')) return false;
  return pattern.split('/').every((segment) => segment !== '' && segment !== '.' && segment !== '..');
}

function isGlobList(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isAllowedGlob) && new Set(value).size === value.length;
}

export function parseSelection(value: JsonValue | undefined, limits: ImportLimits): MarkdownSelection {
  const invalid = () => fail('import.source.invalid_selection');
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw invalid();
  try {
    canonicalJson(value, limits.selectionBytes, limits.jsonNodes);
  } catch (error) {
    if (error instanceof ImportBundleError && error.code === 'import.bound.exceeded') throw error;
    throw invalid();
  }
  const { instance, dataset, include, exclude } = value;
  if (Object.keys(value).some((key) => !SELECTION_KEYS.includes(key))) throw invalid();
  if (!isStableName(instance, limits.refFieldBytes) || !isStableName(dataset, limits.refFieldBytes)) throw invalid();
  if (include !== undefined && !isGlobList(include)) throw invalid();
  if (exclude !== undefined && !isGlobList(exclude)) throw invalid();
  return { instance, dataset, ...(include !== undefined && { include }), ...(exclude !== undefined && { exclude }) };
}

const matchesAny = (key: string, patterns: readonly string[]): boolean => patterns.some((pattern) => posix.matchesGlob(key, pattern));

// --- inventory ---------------------------------------------------------------

const nameDecoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

export function decodeName(bytes: Uint8Array): string {
  try {
    return nameDecoder.decode(bytes);
  } catch {
    throw fail('import.source.invalid_encoding');
  }
}

const stampOf = ({ dev, ino, size, mtimeNs, ctimeNs }: BigIntStats): FileStamp => ({ dev, ino, size, mtimeNs, ctimeNs });

const sameStamp = (a: FileStamp, b: FileStamp): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

/** A file system error as a fixed code; the error itself holds the path and never leaves. */
function fsFailure(error: unknown): ImportSourceFailureError {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return fail(code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' ? 'import.source.changed' : 'import.source.read_failed');
}

const MARKDOWN_EXTENSION = /\.(md|markdown)$/;

/** The filename without its one Markdown extension. */
const stemOf = (name: string): string => name.replace(MARKDOWN_EXTENSION, '');

function assertKey(key: string, name: string, limits: ImportLimits): void {
  if (name.includes('\\')) throw fail('import.source.unsupported_entry');
  if (Buffer.byteLength(name, 'utf8') > limits.pathSegmentBytes) throw boundExceeded(limits.pathSegmentBytes);
  const limit = Math.min(limits.pathBytes, limits.refFieldBytes);
  if (Buffer.byteLength(key, 'utf8') > limit) throw boundExceeded(limit);
}

async function openRoot(input: ImportInputRef): Promise<{ root: string; stamp: FileStamp }> {
  if (input.kind !== 'directory') throw fail('import.source.unavailable');
  const given = resolve(input.locator);
  try {
    const stats = await lstat(given, { bigint: true });
    if (stats.isSymbolicLink()) throw fail('import.source.unsupported_entry');
    if (!stats.isDirectory()) throw fail('import.source.unavailable');
    return { root: await realpath(given), stamp: stampOf(stats) };
  } catch (error) {
    if (error instanceof ImportSourceFailureError) throw error;
    throw fail('import.source.unavailable');
  }
}

async function scan(input: ImportInputRef, selection: MarkdownSelection, limits: ImportLimits, signal: AbortSignal, account: IndexAccount): Promise<Listing> {
  const { root, stamp } = await openRoot(input);
  const include = selection.include;
  const exclude = selection.exclude ?? [];
  const files = new Map<string, FileEntry>();
  const directories = new Map<string, FileStamp>();
  const excludedKeys: string[] = [];
  let pages = 0;

  const leaveOut = (key: string): void => {
    if (Buffer.byteLength(key, 'utf8') > limits.diagnosticMessageBytes) throw boundExceeded(limits.diagnosticMessageBytes);
    account.charge(key);
    excludedKeys.push(key);
  };

  account.charge('');
  directories.set('', stamp);
  const pending = [''];

  const visit = async (parent: string, name: string): Promise<void> => {
    const key = parent === '' ? name : `${parent}/${name}`;
    if (name === '.git') return leaveOut(key);
    let stats: BigIntStats;
    try {
      stats = await lstat(join(root, key), { bigint: true });
    } catch (error) {
      throw fsFailure(error);
    }
    if (stats.isDirectory()) {
      if (matchesAny(key, exclude) || exclude.includes(`${key}/**`)) return leaveOut(key);
      assertKey(key, name, limits);
      account.charge(key);
      directories.set(key, stampOf(stats));
      pending.push(key);
      return;
    }
    if (matchesAny(key, exclude)) return leaveOut(key);
    // Refused whatever `include` says: where it points is never looked at.
    if (stats.isSymbolicLink()) throw fail('import.source.unsupported_entry');
    if (include !== undefined && !matchesAny(key, include)) return leaveOut(key);
    if (!stats.isFile()) throw fail('import.source.unsupported_entry');
    assertKey(key, name, limits);
    const markdown = MARKDOWN_EXTENSION.test(name);
    if (markdown && stemOf(name) === '') throw fail('import.source.unsupported_entry');
    try {
      await access(join(root, key), constants.R_OK);
    } catch (error) {
      throw fsFailure(error);
    }
    account.charge(key);
    files.set(key, { key, stamp: stampOf(stats), markdown });
    if (markdown) pages += 1;
  };

  for (let parent = pending.pop(); parent !== undefined; parent = pending.pop()) {
    signal.throwIfAborted();
    try {
      // Names as bytes, so a name that is not UTF-8 is refused instead of being replaced.
      const directory = await opendir(join(root, parent), { encoding: 'buffer' as BufferEncoding });
      for await (const entry of directory) {
        signal.throwIfAborted();
        await visit(parent, decodeName(entry.name as unknown as Buffer));
      }
    } catch (error) {
      if (error instanceof ImportSourceFailureError || error instanceof ImportBundleError || signal.aborted) throw error;
      throw fsFailure(error);
    }
  }

  if (pages === 0) throw fail('import.source.no_pages');
  // The listing order of a directory is not fixed.
  excludedKeys.sort();
  return { root, files, directories, excludedKeys };
}

/** Only the keys NFC respells: a key already written in NFC is found in `files` itself. */
export function buildNfcIndex(files: ReadonlyMap<string, FileEntry>, account: IndexAccount): Map<string, FileEntry | null> {
  const index = new Map<string, FileEntry | null>();
  for (const [key, file] of files) {
    const normalized = key.normalize('NFC');
    if (normalized === key) continue;
    account.charge(normalized);
    index.set(normalized, index.has(normalized) ? null : file);
  }
  return index;
}

export async function scanFolder(input: ImportInputRef, selection: MarkdownSelection, limits: ImportLimits, signal: AbortSignal): Promise<Inventory> {
  const account = new IndexAccount(limits.indexBudgetBytes);
  const listing = await scan(input, selection, limits, signal, account);
  const inventory: Inventory = { ...listing, nfcKeys: buildNfcIndex(listing.files, account) };
  accounts.set(inventory, account);
  return inventory;
}

// --- stable reads ------------------------------------------------------------

/** The root and every directory above `key` are still the ones the inventory saw. */
async function assertAncestors(inventory: Inventory, key: string): Promise<void> {
  const segments = key.split('/').slice(0, -1);
  for (let depth = 0; depth <= segments.length; depth++) {
    const directory = segments.slice(0, depth).join('/');
    const seen = inventory.directories.get(directory);
    let stats: BigIntStats;
    try {
      stats = await lstat(join(inventory.root, directory), { bigint: true });
    } catch (error) {
      throw depth === 0 ? fail('import.source.unavailable') : fsFailure(error);
    }
    if (!seen || !stats.isDirectory() || !sameStamp(seen, stampOf(stats))) throw fail('import.source.changed');
  }
}

async function openUnchanged(inventory: Inventory, file: FileEntry, path: string): Promise<FileHandle> {
  const changed = () => fail('import.source.changed');
  await assertAncestors(inventory, file.key);
  let handle: FileHandle;
  try {
    const before = await lstat(path, { bigint: true });
    if (!before.isFile() || !sameStamp(before, file.stamp)) throw changed();
    const real = await realpath(path);
    if (!real.startsWith(inventory.root.endsWith(sep) ? inventory.root : inventory.root + sep) || dirname(real) !== dirname(path)) throw changed();
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    throw error instanceof ImportSourceFailureError ? error : fsFailure(error);
  }
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || !sameStamp(opened, file.stamp)) throw changed();
    await assertAncestors(inventory, file.key);
  } catch (error) {
    await handle.close().catch(() => {});
    throw error instanceof ImportSourceFailureError ? error : fsFailure(error);
  }
  return handle;
}

/** The bytes of one inventoried file, in chunks; fails if the file is not the one the inventory saw. */
export async function* readStableFile(inventory: Inventory, file: FileEntry, maxBytes: number, signal: AbortSignal): AsyncIterable<Uint8Array> {
  signal.throwIfAborted();
  if (inventory.files.get(file.key) !== file) throw fail('import.source.changed');
  if (file.stamp.size > BigInt(maxBytes)) throw boundExceeded(maxBytes);
  const handle = await openUnchanged(inventory, file, join(inventory.root, file.key));
  try {
    const size = Number(file.stamp.size);
    let total = 0;
    for (;;) {
      signal.throwIfAborted();
      // A new buffer each time: the consumer may still hold the previous one.
      const buffer = Buffer.allocUnsafe(Math.min(IMPORT_LIMITS.ioChunkBytes, Math.max(1, size - total + 1)));
      let bytesRead: number;
      try {
        ({ bytesRead } = await handle.read(buffer, 0, buffer.length, null));
      } catch (error) {
        throw fsFailure(error);
      }
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) throw boundExceeded(maxBytes);
      if (total > size) throw fail('import.source.changed');
      yield buffer.subarray(0, bytesRead);
    }
    let end: BigIntStats;
    try {
      end = await handle.stat({ bigint: true });
    } catch (error) {
      throw fsFailure(error);
    }
    if (total !== size || !sameStamp(stampOf(end), file.stamp)) throw fail('import.source.changed');
  } finally {
    await handle.close().catch(() => {});
  }
}

function assertSameInventory(before: Listing, after: Listing): void {
  const same = <T>(a: ReadonlyMap<string, T>, b: ReadonlyMap<string, T>, equal: (x: T, y: T) => boolean): boolean => {
    if (a.size !== b.size) return false;
    for (const [key, value] of a) {
      const other = b.get(key);
      if (other === undefined || !equal(value, other)) return false;
    }
    return true;
  };
  if (
    before.root !== after.root ||
    !same(before.directories, after.directories, sameStamp) ||
    !same(before.files, after.files, (x, y) => sameStamp(x.stamp, y.stamp)) ||
    before.excludedKeys.length !== after.excludedKeys.length ||
    before.excludedKeys.some((key, i) => key !== after.excludedKeys[i])
  ) {
    throw fail('import.source.changed');
  }
}

async function assertUnchanged(inventory: Inventory, selection: MarkdownSelection, limits: ImportLimits, signal: AbortSignal): Promise<void> {
  const account = accountOf(inventory);
  const mark = account.used;
  try {
    const again = await scan({ kind: 'directory', locator: inventory.root }, selection, limits, signal, account);
    assertSameInventory(inventory, again);
  } catch (error) {
    // Anything the first scan accepted and this one cannot is a change.
    if (error instanceof ImportBundleError || signal.aborted) throw error;
    throw fail('import.source.changed');
  } finally {
    account.releaseTo(mark);
  }
}

/** Lists the folder again and reads every consumed file again; anything different is a failure. */
export async function verifyFolder(
  inventory: Inventory,
  selection: MarkdownSelection,
  digests: ReadonlyMap<string, string>,
  limits: ImportLimits,
  signal: AbortSignal,
): Promise<void> {
  await assertUnchanged(inventory, selection, limits, signal);
  for (const [key, digest] of digests) {
    const file = inventory.files.get(key);
    if (!file) throw fail('import.source.changed');
    const hash = createHash('sha256');
    for await (const chunk of readStableFile(inventory, file, file.markdown ? limits.bodyBytes : limits.blobBytes, signal)) hash.update(chunk);
    if (hash.digest('hex') !== digest) throw fail('import.source.changed');
  }
  await assertUnchanged(inventory, selection, limits, signal);
}

// --- page graph --------------------------------------------------------------

/** A ref whose id is the digest of the natural key, so it stays within the ref limits. */
export function derivedRef<K extends RefKind>(kind: K, naturalKey: JsonValue, limits: ImportLimits) {
  return encodeBundleRef(kind, `derived:${sha256Hex(canonicalJson(naturalKey, limits.lineBytes - 1))}`);
}

const parentKey = (key: string): string => key.slice(0, Math.max(0, key.lastIndexOf('/')));
export const baseName = (key: string): string => key.slice(key.lastIndexOf('/') + 1);

export function buildPageIndex(inventory: Inventory, limits: ImportLimits): PageIndex {
  const account = accountOf(inventory);
  const representatives = new Map<string, string>();
  const indexWins = new Set<string>();
  for (const [directory] of inventory.directories) {
    const prefix = directory === '' ? '' : `${directory}/`;
    const index = `${prefix}index.md`;
    const readme = `${prefix}README.md`;
    const representative = inventory.files.has(index) ? index : inventory.files.has(readme) ? readme : null;
    if (representative === null) continue;
    account.charge(directory, representative);
    representatives.set(directory, representative);
    if (representative === index && inventory.files.has(readme)) {
      account.charge(readme);
      indexWins.add(readme);
    }
  }

  const pages = new Map<string, PageRecord>();
  for (const file of inventory.files.values()) {
    if (!file.markdown) continue;
    const directory = parentKey(file.key);
    const stem = stemOf(baseName(file.key));
    const portal = representatives.get(directory) === file.key;
    const folders = directory === '' ? [] : directory.split('/');
    // A folder's own page hangs under the folder above; the root's page under nothing.
    const above = portal ? (directory === '' ? null : parentKey(directory)) : directory;
    const representative = above === null ? undefined : representatives.get(above);
    const ref = encodeBundleRef('page', file.key);
    const pathCandidate = portal && directory !== '' ? folders : [...folders, stem];
    const title = pathCandidate[pathCandidate.length - 1];
    const page: PageRecord = {
      kind: 'page',
      ref,
      parent: representative === undefined ? null : encodeBundleRef('page', representative),
      parentMissing: representative === undefined && above !== null && above !== '',
      title,
      pathCandidate,
      pageKind: portal ? 'portal' : 'ordinary',
      creator: null,
      currentRevision: derivedRef('revision', [ref, 0], limits),
      historyAccess: 'unknown',
      historyAccessEvidence: ['Only the current file is available'],
      historyOrder: { kind: 'source-evidence', evidence: ['One current file'] },
    };
    account.charge(file.key, ref, title, ...pathCandidate, page.parent ?? '', page.currentRevision);
    pages.set(file.key, page);
  }
  return { pages, indexWins };
}
