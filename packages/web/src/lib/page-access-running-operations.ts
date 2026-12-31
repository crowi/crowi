/**
 * The policy changes and moves this browser is still waiting for, kept so a reload or a reopened view shows their
 * progress again. Only the actor, the Page, a move's destination and the operation id are stored — never bindings or
 * the idempotency key. The Page's path finds the record from a not-found view; the other actors' records are removed on a sign-out or an account
 * switch, so no path the last user managed is left for the next one. A browser that refuses storage keeps nothing.
 */
export type RunningPageAccessOperation = Readonly<{
  actorId: string;
  /** Empty for the move of a folder, which has no Page of its own. */
  pageId: string;
  pagePath: string;
  operationId: string;
  /** Absent for a policy change. */
  kind?: 'move';
  toPath?: string;
  /** Set when the pages under the moved path move with it. */
  subtree?: true;
}>;

const STORAGE_KEY = 'crowi.pageAccess.runningOperations';
const NONE: readonly RunningPageAccessOperation[] = Object.freeze([]);
const listeners = new Set<() => void>();

const isRecord = (value: unknown): value is RunningPageAccessOperation => {
  const entry = value as Partial<RunningPageAccessOperation> | null;
  return (
    typeof entry?.actorId === 'string' &&
    typeof entry.pageId === 'string' &&
    typeof entry.pagePath === 'string' &&
    typeof entry.operationId === 'string' &&
    (entry.kind === undefined || (entry.kind === 'move' && typeof entry.toPath === 'string')) &&
    (entry.subtree === undefined || entry.subtree === true)
  );
};

export const pageAccessChangesOf = (entries: readonly RunningPageAccessOperation[]): readonly RunningPageAccessOperation[] =>
  entries.filter((entry) => entry.kind === undefined);

export const pageMovesOf = (entries: readonly RunningPageAccessOperation[]): readonly RunningPageAccessOperation[] =>
  entries.filter((entry) => entry.kind === 'move');

const trimSlashes = (path: string): string => (path === '/' ? path : path.replace(/\/+$/, ''));

/**
 * Whether `path` is where the move started or where it goes, a folder's trailing `/` aside — or, when the pages under
 * them move too, under either. `/` matches only itself.
 */
export const moveConcernsPath = (move: RunningPageAccessOperation, path: string): boolean => {
  const at = trimSlashes(path);
  const ends = [trimSlashes(move.pagePath), ...(move.toPath === undefined ? [] : [trimSlashes(move.toPath)])];
  if (ends.includes(at)) return true;
  return move.subtree === true && !ends.includes('/') && ends.some((end) => at.startsWith(`${end}/`));
};

// The moves a dialog in this tab is following itself, which then reports their end; their banners stay out of the way.
const followedHere = new Set<string>();

export const isMoveFollowedHere = (operationId: string): boolean => followedHere.has(operationId);

export function followMoveHere(operationId: string): () => void {
  followedHere.add(operationId);
  for (const listener of listeners) listener();
  return () => {
    if (!followedHere.delete(operationId)) return;
    for (const listener of listeners) listener();
  };
}

const parse = (raw: string | null): readonly RunningPageAccessOperation[] => {
  try {
    const parsed: unknown = JSON.parse(raw ?? '[]');
    return Array.isArray(parsed) ? parsed.filter(isRecord) : NONE;
  } catch {
    return NONE;
  }
};

// The last read, so a subscriber sees the same array until the stored text changes.
let cache: { raw: string | null; entries: readonly RunningPageAccessOperation[] } = { raw: null, entries: NONE };

export function readRunningPageAccessOperations(): readonly RunningPageAccessOperation[] {
  let raw: string | null = null;
  try {
    raw = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    return NONE;
  }
  if (raw === cache.raw) return cache.entries;
  cache = { raw, entries: parse(raw) };
  return cache.entries;
}

function write(entries: readonly RunningPageAccessOperation[]): void {
  try {
    if (entries.length === 0) window.localStorage.removeItem(STORAGE_KEY);
    else window.localStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    return;
  }
  for (const listener of listeners) listener();
}

export function subscribeRunningPageAccessOperations(listener: () => void): () => void {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY || event.key === null) listener();
  };
  window.addEventListener('storage', onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('storage', onStorage);
  };
}

/**
 * The records another tab removed, which it does once it has seen a change end. This tab's row goes with its record,
 * possibly before it saw the end itself.
 */
export function subscribeRemovedElsewhere(listener: (removed: readonly RunningPageAccessOperation[]) => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key !== STORAGE_KEY) return;
    const kept = new Set(parse(event.newValue).map((entry) => entry.operationId));
    const removed = parse(event.oldValue).filter((entry) => !kept.has(entry.operationId));
    if (removed.length > 0) listener(removed);
  };
  window.addEventListener('storage', onStorage);
  return () => window.removeEventListener('storage', onStorage);
}

export function rememberRunningPageAccessOperation(entry: RunningPageAccessOperation): void {
  write([...readRunningPageAccessOperations().filter((other) => other.operationId !== entry.operationId), entry]);
}

export function forgetRunningPageAccessOperation(operationId: string): void {
  const entries = readRunningPageAccessOperations();
  const kept = entries.filter((entry) => entry.operationId !== operationId);
  if (kept.length !== entries.length) write(kept);
}

/** Drop every record that is not this actor's; `null` (a sign-out) drops them all. */
export function forgetOtherActorsRunningPageAccessOperations(actorId: string | null): void {
  const entries = readRunningPageAccessOperations();
  const kept = entries.filter((entry) => entry.actorId === actorId);
  if (kept.length !== entries.length) write(kept);
}
