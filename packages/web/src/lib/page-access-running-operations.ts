/**
 * The policy changes this browser is still waiting for, kept so a reload or a reopened panel shows their progress
 * again. Only the actor, the Page and the operation id are stored — never bindings or the idempotency key. The Page's
 * path finds the change from a not-found view; the other actors' records are removed on a sign-out or an account
 * switch, so no path the last user managed is left for the next one. A browser that refuses storage keeps nothing.
 */
export type RunningPageAccessOperation = Readonly<{ actorId: string; pageId: string; pagePath: string; operationId: string }>;

const STORAGE_KEY = 'crowi.pageAccess.runningOperations';
const NONE: readonly RunningPageAccessOperation[] = Object.freeze([]);
const listeners = new Set<() => void>();

const isRecord = (value: unknown): value is RunningPageAccessOperation => {
  const entry = value as Partial<RunningPageAccessOperation> | null;
  return typeof entry?.actorId === 'string' && typeof entry.pageId === 'string' && typeof entry.pagePath === 'string' && typeof entry.operationId === 'string';
};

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
