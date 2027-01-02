/**
 * What the selection holds: its spaces, pages and non-page items, their current attachments, and the page records and
 * people made from them. The same scan reads it again before the bundle is sealed.
 */
import {
  canonicalJson,
  encodeBundleRef,
  type ImportLimits,
  type ImportObserve,
  ImportSourceFailureError,
  indexEntryCharge,
  type JsonValue,
  type PageRecord,
  type PersonRecord,
  sha256Hex,
} from '@crowi/import-contract';

import type { BudgetScope, RetainedBudget } from './budget';
import {
  type AttachmentMeta,
  asSourceFailure,
  CHILD_LABELS,
  CONTAINER_LABELS,
  type ConfluenceClient,
  type ConfluenceSelection,
  type ContainerKind,
  type EntityKind,
  type EntityMeta,
  isForbiddenOrMissing,
  isReadableKind,
  type ReadableKind,
  type SpaceMeta,
} from './client';
import { CONFLUENCE_REQUESTS } from './observation';
import { scrubText } from './scrub';

export type { EntityKind };
export type EntityKey = `${EntityKind}:${string}`;

export const keyOf = (kind: EntityKind, id: string): EntityKey => `${kind}:${id}`;

export interface IndexedEntity extends Omit<EntityMeta, 'kind' | 'body'> {
  kind: EntityKind;
  /** The order among the children of the parent, as the listing gave it. */
  childPosition: number | null;
  /** The fields of the item itself, to see whether it changed. */
  digest: string;
}

export interface OmittedItem {
  type: string;
  id: string;
  parent: EntityKey;
}

export interface PageNotes {
  /** Placed differently from the source. */
  projected: Set<EntityKey>;
  shortened: Set<EntityKey>;
  missingHomepage: Set<string>;
}

export interface ConfluenceIndex {
  spaces: Map<string, SpaceMeta>;
  entities: Map<EntityKey, IndexedEntity>;
  /** Parents before their children. Empty in the scan before sealing, which compares the source alone. */
  pages: Map<EntityKey, PageRecord>;
  attachments: Map<string, AttachmentMeta>;
  /** The spaces selected as a whole. */
  spaceRoots: Set<string>;
  omitted: Map<string, OmittedItem>;
  emptySpaces: Set<string>;
  notes: PageNotes;
}

export interface ReadObservation {
  bodyDigests: ReadonlyMap<string, string>;
  personDigests: ReadonlyMap<string, string>;
  principalId: string;
}

export const attachmentKey = (pageId: string, attachmentId: string): string => `${pageId}\0${attachmentId}`;

const LINE = 1024 * 1024;

export const digestOf = (value: JsonValue): string => sha256Hex(canonicalJson(value, LINE));

const numberText = (value: number | null): string | null => (value === null ? null : String(value));

export const metadataDigest = (item: Omit<EntityMeta, 'kind' | 'body'> & { kind: EntityKind }): string =>
  digestOf([
    item.kind,
    item.id,
    item.title,
    item.status,
    item.spaceId,
    item.parentId,
    item.parentKind,
    numberText(item.position),
    item.authorId,
    item.createdAt,
    item.version && [item.version.number, item.version.authorId, item.version.createdAt],
    item.subtype,
  ]);

const attachmentDigest = (item: AttachmentMeta): string =>
  digestOf([item.id, item.pageId, item.version, item.filename, item.fileSize, item.mediaType, item.fileId, item.authorId, item.createdAt]);

const spaceDigest = (space: SpaceMeta): string => digestOf([space.id, space.key, space.name, space.status, space.homepageId]);

const bytesOf = (value: string): number => Buffer.byteLength(value, 'utf8');

export interface ScanOptions {
  /** For the scopes of cursors, which are given back after each list. */
  retained: RetainedBudget;
  /** The scan that runs again before sealing: what was there before and is gone now is a change. */
  verifying?: boolean;
  observe?: ImportObserve;
}

async function guarded<T>(missing: 'import.source.unavailable' | 'import.source.changed', call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    return asSourceFailure(error, missing);
  }
}

/** Reads the selection. The index is charged to `budget`. */
export async function scanSelection(
  client: ConfluenceClient,
  selection: ConfluenceSelection,
  limits: ImportLimits,
  budget: BudgetScope,
  options: ScanOptions,
): Promise<ConfluenceIndex> {
  const index: ConfluenceIndex = {
    spaces: new Map(),
    entities: new Map(),
    pages: new Map(),
    attachments: new Map(),
    spaceRoots: new Set(),
    omitted: new Map(),
    emptySpaces: new Set(),
    notes: { projected: new Set(), shortened: new Set(), missingHomepage: new Set() },
  };
  const rootMissing = options.verifying ? 'import.source.changed' : 'import.source.unavailable';
  const { entities } = index;
  const charge = (...keys: string[]): void => budget.charge(indexEntryCharge(...keys));

  const inconsistent = (request: string, field: string, value: unknown): never => {
    client.shape(request, field, 'inconsistent', value);
    throw new ImportSourceFailureError('import.source.invalid_response');
  };

  const add = (meta: Omit<EntityMeta, 'kind' | 'body'> & { kind: EntityKind }, childPosition: number | null = null): IndexedEntity => {
    const { body: _body, ...item } = meta as EntityMeta;
    const entity = { ...item, kind: meta.kind, childPosition, digest: metadataDigest(meta) };
    charge(entity.id, entity.title, entity.spaceId, entity.parentId ?? '', entity.digest);
    entities.set(keyOf(entity.kind, entity.id), entity);
    return entity;
  };

  const addSpace = async (id: string, missing: 'import.source.unavailable' | 'import.source.changed'): Promise<void> => {
    if (index.spaces.has(id)) return;
    const space = await guarded(missing, () => client.getSpace(id));
    if (space.status !== 'current') throw new ImportSourceFailureError('import.source.invalid_selection');
    charge(space.id, space.key, space.name);
    index.spaces.set(space.id, space);
  };

  for (const root of selection.roots) {
    if (root.kind === 'space') {
      await addSpace(root.id, rootMissing);
      index.spaceRoots.add(root.id);
      continue;
    }
    const page = await guarded(rootMissing, () => client.getPage(root.id));
    await addSpace(page.spaceId, rootMissing);
    if (!entities.has(keyOf('page', page.id))) add(page);
  }

  /** The pages of the space listings; a page found by walking a selected space has to be one of them. */
  const listedInSpace = new Set<EntityKey>();
  for (const spaceId of index.spaceRoots) {
    const scope = options.retained.openScope();
    try {
      let count = 0;
      await guarded('import.source.changed', async () => {
        for await (const page of client.listSpacePages(spaceId, scope)) {
          const request = CONFLUENCE_REQUESTS.spacesPages;
          if (page.spaceId !== spaceId) inconsistent(request, 'results[].spaceId', page.spaceId);
          count += 1;
          const key = keyOf('page', page.id);
          const existing = entities.get(key);
          if (!existing) add(page);
          else if (existing.parentId !== page.parentId) inconsistent(request, 'results[].parentId', page.parentId);
          else if (existing.parentKind !== page.parentKind) inconsistent(request, 'results[].parentType', page.parentKind);
          listedInSpace.add(key);
        }
      });
      if (count === 0) index.emptySpaces.add(spaceId);
    } finally {
      scope.close();
    }
  }

  // Non-page parents of listed pages, up to the top or a page.
  const unreadable = new Set<EntityKey>();
  for (const key of listedInSpace) {
    let child = entities.get(key) as IndexedEntity;
    while (child.parentId !== null && child.parentKind !== null && child.parentKind !== 'page' && child.parentKind !== 'unknown') {
      const kind = child.parentKind as ContainerKind;
      const parentKey = keyOf(kind, child.parentId);
      if (entities.has(parentKey) || unreadable.has(parentKey)) break;
      const parentId = child.parentId;
      let container: EntityMeta;
      try {
        container = await client.getContainer(kind, parentId);
      } catch (error) {
        if (!isForbiddenOrMissing(error)) asSourceFailure(error);
        unreadable.add(parentKey);
        charge(parentKey);
        break;
      }
      if (container.spaceId !== child.spaceId) inconsistent(CONTAINER_LABELS[kind], 'spaceId', container.spaceId);
      child = add(container);
    }
  }

  // Walk the direct children of every item found; the map grows while it is walked.
  const listedUnder = new Map<EntityKey, EntityKey>();
  for (const [parentKey, parent] of entities) {
    if (parent.kind === 'other') continue;
    const parentKind: ReadableKind = parent.kind;
    const request = CHILD_LABELS[parentKind];
    const scope = options.retained.openScope();
    try {
      await guarded('import.source.changed', async () => {
        for await (const child of client.listChildren(parentKind, parent.id, scope)) {
          if (child.spaceId !== parent.spaceId) inconsistent(request, 'results[].spaceId', child.spaceId);
          const kind: EntityKind = isReadableKind(child.type) ? child.type : 'other';
          if (!options.verifying) {
            options.observe?.({
              type: 'convert',
              category: 'block',
              kind: child.type,
              result: kind === 'page' || kind === 'folder' ? 'converted' : kind === 'other' ? 'unsupported' : 'substituted',
            });
          }
          if (child.status === 'archived') {
            charge(child.type, child.id);
            index.omitted.set(`${child.type}:${child.id}`, { type: child.type, id: child.id, parent: parentKey });
            continue;
          }
          if (kind === 'other') client.shape(request, 'results[].type', 'enum', child.type);
          const key = keyOf(kind, child.id);
          if (key === parentKey) inconsistent(request, 'results[].id', child.id);
          const under = listedUnder.get(key);
          if (under !== undefined && under !== parentKey) inconsistent(request, 'results[].id', child.id);
          charge(key, parentKey);
          listedUnder.set(key, parentKey);
          const existing = entities.get(key);
          if (unreadable.has(key)) continue;
          if (existing) {
            if (existing.parentId !== parent.id || existing.parentKind !== parentKind) inconsistent(request, 'parentId', existing.parentId);
            if (existing.status !== 'current') inconsistent(request, 'status', existing.status);
            existing.childPosition = child.childPosition;
          } else if (kind === 'other') {
            add(
              {
                kind,
                id: child.id,
                title: child.title,
                status: 'current',
                spaceId: child.spaceId,
                parentId: parent.id,
                parentKind,
                position: child.childPosition,
                authorId: null,
                createdAt: null,
                version: null,
                subtype: null,
              },
              child.childPosition,
            );
          } else {
            if (kind === 'page' && index.spaceRoots.has(parent.spaceId)) inconsistent(request, 'results[].id', child.id);
            const meta = await guarded('import.source.changed', () => (kind === 'page' ? client.getPage(child.id) : client.getContainer(kind, child.id)));
            if (meta.parentId !== parent.id || meta.parentKind !== parentKind) inconsistent(request, 'parentId', meta.parentId);
            if (meta.spaceId !== parent.spaceId) inconsistent(request, 'spaceId', meta.spaceId);
            if (meta.status !== 'current') inconsistent(request, 'status', meta.status);
            add(meta, child.childPosition);
          }
        }
      });
    } finally {
      scope.close();
    }
  }

  assertNoCycle(index, inconsistent);
  if (![...entities.values()].some((entity) => entity.kind === 'page')) throw new ImportSourceFailureError('import.source.no_pages');

  for (const entity of entities.values()) {
    if (entity.kind !== 'page') continue;
    const scope = options.retained.openScope();
    try {
      await guarded('import.source.changed', async () => {
        for await (const attachment of client.listAttachments(entity.id, scope)) {
          charge(attachment.id, attachment.pageId, attachment.filename, attachment.fileId ?? '', attachment.mediaType ?? '');
          index.attachments.set(attachmentKey(attachment.pageId, attachment.id), attachment);
        }
      });
    } finally {
      scope.close();
    }
  }
  if (options.verifying) return index;
  for (const [key, record] of buildPageRecords(index, selection, limits)) {
    charge(key, record.title, record.parent ?? '', record.creator ?? '', ...record.pathCandidate);
    index.pages.set(key, record);
  }
  return index;
}

const parentKeyOf = (entity: IndexedEntity): EntityKey | null =>
  entity.parentId === null || entity.parentKind === null || entity.parentKind === 'unknown' ? null : keyOf(entity.parentKind, entity.parentId);

function assertNoCycle(index: ConfluenceIndex, inconsistent: (request: string, field: string, value: unknown) => never): void {
  const clear = new Set<EntityKey>();
  for (const start of index.entities.keys()) {
    const path = new Set<EntityKey>();
    let key: EntityKey | null = start;
    while (key !== null && !clear.has(key)) {
      const entity = index.entities.get(key);
      if (!entity) break;
      if (path.has(key)) inconsistent(CONFLUENCE_REQUESTS.pagesGet, 'parentId', entity.parentId);
      path.add(key);
      key = parentKeyOf(entity);
    }
    for (const seen of path) clear.add(seen);
  }
}

// --- page records -------------------------------------------------------------

const DATE_PARTS = /^(.*T\d\d:\d\d:\d\d)(?:\.(\d+))?(Z|[+-]\d\d):?(\d\d)?$/;

/** A source time as the millisecond UTC form of a bundle, and whether something of it was cut off. */
export function bundleDate(value: string): { date: string; reduced: boolean } {
  const [, head, fraction = '', zone, minutes] = DATE_PARTS.exec(value) as RegExpExecArray;
  const offset = zone === 'Z' ? 'Z' : `${zone}:${minutes ?? '00'}`;
  const millis = fraction === '' ? '' : `.${fraction.slice(0, 3).padEnd(3, '0')}`;
  return { date: new Date(Date.parse(`${head}${millis}${offset}`)).toISOString(), reduced: /[1-9]/.test(fraction.slice(3)) };
}

export const derivedSourceId = (naturalKey: JsonValue): string => `derived:${digestOf(naturalKey)}`;

export const pageSourceId = (entity: Pick<IndexedEntity, 'kind' | 'id'>): string => (entity.kind === 'page' ? entity.id : `${entity.kind}:${entity.id}`);

/** The longest prefix of at most `bytes` that ends between code points. */
function truncated(text: string, bytes: number): string {
  let used = 0;
  let end = 0;
  for (const char of text) {
    used += bytesOf(char);
    if (used > bytes) break;
    end += char.length;
  }
  return text.slice(0, end);
}

const SEGMENT_BYTES = 240;

const compareId = (a: string, b: string): number => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);

const orderOf = (entity: IndexedEntity): number => entity.childPosition ?? entity.position ?? Number.POSITIVE_INFINITY;

interface Placement {
  parent: EntityKey | null;
  missing: boolean;
  projected: boolean;
}

/** The page records of everything in the index, parents before their children. */
export function buildPageRecords(index: ConfluenceIndex, selection: ConfluenceSelection, limits: ImportLimits): Map<EntityKey, PageRecord> {
  const { entities, spaces, notes } = index;
  const wholeSpaces = new Set(selection.roots.filter((root) => root.kind === 'space').map((root) => root.id));
  const homepages = new Map<string, EntityKey>();
  for (const spaceId of wholeSpaces) {
    const homepageId = spaces.get(spaceId)?.homepageId;
    const key = homepageId ? keyOf('page', homepageId) : null;
    if (key && entities.get(key)?.spaceId === spaceId) homepages.set(spaceId, key);
    else if (!index.emptySpaces.has(spaceId)) notes.missingHomepage.add(spaceId);
  }

  const placement = (key: EntityKey, entity: IndexedEntity): Placement => {
    const homepage = homepages.get(entity.spaceId);
    if (key === homepage) return { parent: null, missing: false, projected: entity.parentId !== null };
    if (entity.parentId === null) {
      return homepage ? { parent: homepage, missing: false, projected: true } : { parent: null, missing: false, projected: false };
    }
    const parent = parentKeyOf(entity);
    if (parent !== null && entities.has(parent)) return { parent, missing: false, projected: false };
    // Above a selected page, outside the selection; inside a selected space, a parent that cannot be read.
    const outside = entity.parentKind !== 'unknown' && !wholeSpaces.has(entity.spaceId);
    return { parent: null, missing: !outside, projected: false };
  };

  const placements = new Map<EntityKey, Placement>();
  const children = new Map<EntityKey, EntityKey[]>();
  const roots: EntityKey[] = [];
  for (const [key, entity] of entities) {
    const place = placement(key, entity);
    placements.set(key, place);
    if (place.projected) notes.projected.add(key);
    if (place.parent === null) roots.push(key);
    else {
      const list = children.get(place.parent);
      if (list) list.push(key);
      else children.set(place.parent, [key]);
    }
  }

  const compare = (a: EntityKey, b: EntityKey): number => {
    const left = entities.get(a) as IndexedEntity;
    const right = entities.get(b) as IndexedEntity;
    return (
      compareId(left.spaceId, right.spaceId) ||
      Number(homepages.get(right.spaceId) === b) - Number(homepages.get(left.spaceId) === a) ||
      orderOf(left) - orderOf(right) ||
      (left.kind < right.kind ? -1 : left.kind > right.kind ? 1 : 0) ||
      compareId(left.id, right.id)
    );
  };
  // `||` passes over NaN, which two missing positions give.
  const sorted = (keys: EntityKey[]): EntityKey[] => keys.sort(compare);

  const pages = new Map<EntityKey, PageRecord>();
  const stack = sorted(roots).reverse();
  while (stack.length > 0) {
    const key = stack.pop() as EntityKey;
    const entity = entities.get(key) as IndexedEntity;
    const { parent, missing } = placements.get(key) as Placement;
    const parentPage = parent === null ? null : (pages.get(parent) as PageRecord);

    const title = scrubText(entity.title) || `Untitled ${entity.id}`;
    const segment = truncated(title, SEGMENT_BYTES);
    let path = [...(parentPage?.pathCandidate ?? []), segment];
    let size = path.reduce((sum, part) => sum + bytesOf(part) + 1, 0);
    let dropped = 0;
    while (size > limits.pathBytes && dropped < path.length - 1) {
      size -= bytesOf(path[dropped]) + 1;
      dropped += 1;
    }
    path = path.slice(dropped);
    if (segment !== title || entity.title === '' || dropped > 0 || (parent !== null && notes.shortened.has(parent))) notes.shortened.add(key);

    const ref = encodeBundleRef('page', pageSourceId(entity));
    const revision = encodeBundleRef('revision', derivedSourceId([ref, entity.version?.number ?? 0]));
    const created = entity.createdAt === null ? null : bundleDate(entity.createdAt).date;
    pages.set(key, {
      kind: 'page',
      ref,
      parent: parentPage?.ref ?? null,
      parentMissing: missing,
      title,
      pathCandidate: path,
      pageKind: entity.kind === 'folder' || children.has(key) || homepages.get(entity.spaceId) === key ? 'portal' : 'ordinary',
      creator: entity.authorId === null ? null : encodeBundleRef('person', entity.authorId),
      ...(created !== null && { createdAt: created }),
      currentRevision: revision,
      historyAccess: 'unknown',
      historyAccessEvidence: ['Historical viewers were not verified'],
      historyOrder: { kind: 'source-evidence', evidence: ['Only the current version is requested'] },
    });
    stack.push(...sorted(children.get(key) ?? []).reverse());
  }
  return pages;
}

// --- people -------------------------------------------------------------------

export interface PersonReading {
  displayName: string;
  email: string | null;
  missingAttributes: PersonRecord['missingAttributes'];
  digest: string;
}

const NO_USERNAME = 'Confluence Cloud does not provide user names.';
const EMAIL = /^[^\s@]+@[^\s@]+$/;

function fallback(accountId: string, reason: string, digest: string): PersonReading {
  return {
    displayName: `Confluence user ${accountId}`,
    email: null,
    missingAttributes: [
      { field: 'displayName', reason },
      { field: 'email', reason },
      { field: 'username', reason: NO_USERNAME },
    ],
    digest,
  };
}

/** One account. What cannot be read about it is left out with the reason; other failures stop. */
export async function readPerson(client: ConfluenceClient, accountId: string): Promise<PersonReading> {
  let user: Awaited<ReturnType<ConfluenceClient['getUser']>>;
  try {
    user = await client.getUser(accountId);
  } catch (error) {
    if (!isForbiddenOrMissing(error)) asSourceFailure(error);
    return fallback(accountId, 'The account cannot be read.', digestOf(['unreadable']));
  }
  if (user.accountId !== accountId) {
    client.shape(CONFLUENCE_REQUESTS.usersGet, 'accountId', 'inconsistent', user.accountId);
    return fallback(accountId, 'The source answered with another account.', digestOf(['mismatch']));
  }
  if (user.displayName === null || user.displayName.trim() === '') {
    return fallback(accountId, 'The account has no display name.', digestOf(['unnamed']));
  }
  const displayName = scrubText(user.displayName);
  const email = user.email !== null && EMAIL.test(user.email) && scrubText(user.email) === user.email ? user.email : null;
  return {
    displayName,
    email,
    missingAttributes: [
      ...(email === null ? [{ field: 'email' as const, reason: 'The email address is not public.' }] : []),
      { field: 'username', reason: NO_USERNAME },
    ],
    digest: digestOf([displayName, email]),
  };
}

// --- the comparison before sealing --------------------------------------------

const changed = () => new ImportSourceFailureError('import.source.changed');

/** The account of the credentials; an account the service refuses is `access_denied`. */
export async function readPrincipal(client: ConfluenceClient): Promise<string> {
  try {
    return await client.getMe();
  } catch (error) {
    const status = (error as { status?: unknown }).status;
    if (status === 401 || status === 403) throw new ImportSourceFailureError('import.source.access_denied');
    return asSourceFailure(error);
  }
}

function sameEntries<T>(a: ReadonlyMap<string, T>, b: ReadonlyMap<string, T>, describe: (value: T) => string): boolean {
  if (a.size !== b.size) return false;
  for (const [key, value] of a) {
    const other = b.get(key);
    if (other === undefined || describe(value) !== describe(other)) return false;
  }
  return true;
}

/** Reads the selection, the current bodies and the people again; any difference is `changed`. */
export async function verifySelection(
  client: ConfluenceClient,
  selection: ConfluenceSelection,
  index: ConfluenceIndex,
  observed: ReadObservation,
  limits: ImportLimits,
  budget: RetainedBudget,
): Promise<void> {
  const scope = budget.openScope();
  try {
    let again: ConfluenceIndex;
    try {
      again = await scanSelection(client, selection, limits, scope, { retained: budget, verifying: true });
    } catch (error) {
      if ((error as { code?: unknown }).code === 'import.source.no_pages') throw changed();
      throw error;
    }
    const entity = (item: IndexedEntity) => `${item.digest} ${item.childPosition}`;
    if (
      !sameEntries(index.spaces, again.spaces, spaceDigest) ||
      !sameEntries(index.entities, again.entities, entity) ||
      !sameEntries(index.attachments, again.attachments, attachmentDigest) ||
      !sameEntries(index.omitted, again.omitted, (item) => `${item.type} ${item.parent}`) ||
      index.emptySpaces.size !== again.emptySpaces.size ||
      [...index.emptySpaces].some((id) => !again.emptySpaces.has(id))
    ) {
      throw changed();
    }
    for (const item of index.entities.values()) {
      if (item.kind !== 'page') continue;
      const page = await guarded('import.source.changed', () => client.getPage(item.id, { body: true }));
      if (metadataDigest(page) !== item.digest || sha256Hex(Buffer.from(page.body as string, 'utf8')) !== observed.bodyDigests.get(item.id)) throw changed();
    }
    for (const [accountId, digest] of observed.personDigests) {
      if ((await readPerson(client, accountId)).digest !== digest) throw changed();
    }
    const principal = await readPrincipal(client);
    if (principal !== observed.principalId) {
      client.shape(CONFLUENCE_REQUESTS.usersCurrent, 'accountId', 'inconsistent', principal);
      throw changed();
    }
  } finally {
    scope.close();
  }
}
