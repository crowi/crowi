import { createHash, type Hash } from 'node:crypto';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { parseCreationReceipt } from 'src/models/access-components';
import { type CutoverEvidence, readActivationAndCutover } from 'src/models/authorization-activation-state';
import { isObjectId, SnapshotIntegrityError } from 'src/models/authorization-model-support';
import { findExpiredPendingOperations } from 'src/models/authorization-operation';
import { canonicalizeBindings, objectIdHex as hex } from 'src/models/page-access-canonical';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope, scanPolicyHeadsForInventory } from 'src/models/page-access-policy';
import { readSnapshotManifest, scanSnapshotManifests } from 'src/models/page-access-snapshot-manifest';
import { checkPageLinkClaimRelations, scanPageLinkClaimActors } from 'src/models/page-link-claim';
import { STATUS_DELETED } from 'src/models/page-visibility';
import { readEveryoneRole } from 'src/models/role';
import { findActiveUserIdsPrimary } from 'src/models/user';
import { readUserAuthorizationState, scanUserAuthorizationStates, type UserAuthorizationSnapshot } from 'src/models/user-authorization-state';
import { type ImportResumeReadContext, readImportResumeReadContext } from 'src/service/import/authority';
import type { ImportResumeOwnedRows } from 'src/service/import/page-publication';
import { readRequestAuthority } from 'src/service/page-authorization-evaluator';
import { isFollowsDefaultHead } from './default-overlay';
import { isTopPagePath, readVerifiedBindings, resolveNearestAnchor } from './anchor-resolver';
import { inspectCutoverSearchConfiguration, matchesSearchReceipt } from './cutover-search';
import { computeActionableManagers, deriveLegacyAccessTarget, isLegacyPublicGrant, type LegacyAccessTarget, type RawLegacyAcl } from './policy-bindings';
import { buildRecoveryReport } from './recovery-inventory';

/**
 * The read-only half of the legacy ACL migration: which stored Pages the migration covers and in what order, what the
 * migrated state of each must be, and whether the database holds exactly that. The backfill writes towards the same
 * expectations this module checks; nothing here writes.
 *
 * Every walk is a 100-row primary cursor. Digests are streamed over rows in a fixed order and are observations of what
 * was read — evidence for the cutover record, never the identity of a compare-and-set.
 */

export const MIGRATION_BATCH = 100;
const SAMPLE_LIMIT = 20;
const MAX_CLAIMS = 512;

export type CutoverDifferenceKind = 'binding' | 'pointer' | 'claim' | 'relation' | 'topology' | 'malformed' | 'limit' | 'pending' | 'top-page-not-public';

export const CUTOVER_DIFFERENCE_KINDS: readonly CutoverDifferenceKind[] = [
  'binding',
  'pointer',
  'claim',
  'relation',
  'topology',
  'malformed',
  'limit',
  'pending',
  'top-page-not-public',
];

export type CutoverReconciliation = {
  counts: Record<CutoverDifferenceKind, number>;
  samples: ReadonlyArray<{ id: string; code: CutoverDifferenceKind }>;
  source: CutoverEvidence['source'];
  target: CutoverEvidence['target'];
  orphanSnapshots: number;
  retained: { dormantPrincipals: number; managerlessPages: number };
};

/** Collects differences: every one is counted, the first twenty (one per id and code) are kept as samples. */
export class DifferenceCollector {
  readonly counts: Record<CutoverDifferenceKind, number> = {
    binding: 0,
    pointer: 0,
    claim: 0,
    relation: 0,
    topology: 0,
    malformed: 0,
    limit: 0,
    pending: 0,
    'top-page-not-public': 0,
  };
  readonly samples: { id: string; code: CutoverDifferenceKind }[] = [];
  private readonly seen = new Set<string>();

  add(code: CutoverDifferenceKind, id: string | null, count = 1): void {
    this.counts[code] += count;
    if (id === null) return;
    const key = `${code}:${id}`;
    if (this.seen.has(key) || this.samples.length >= SAMPLE_LIMIT) return;
    this.seen.add(key);
    this.samples.push({ id, code });
  }

  get total(): number {
    return CUTOVER_DIFFERENCE_KINDS.reduce((sum, kind) => sum + this.counts[kind], 0);
  }
}

// ---------------------------------------------------------------------------------------------
// The Pages the migration covers
// ---------------------------------------------------------------------------------------------

export type MigrationPageClass = 'live' | 'trash' | 'stub';

export type MigrationPageRow = Readonly<Record<string, unknown> & { _id: Types.ObjectId }>;

/**
 * What the migration does with one stored row. A Page without a creation receipt or with a published one is a target;
 * a prepared creation is still waiting for its owner (a pending item, resolved before the cutover), a cancelled one is
 * a tombstone left as it is, and a receipt that cannot be read is malformed.
 */
export function classifyMigrationRow(
  row: MigrationPageRow,
): { kind: 'target'; class: MigrationPageClass } | { kind: 'excluded'; reason: 'prepared' | 'cancelled' } | { kind: 'malformed' } {
  const receipt = parseCreationReceipt(row as Record<string, unknown>);
  if (receipt === 'malformed') return { kind: 'malformed' };
  if (receipt && receipt.state === 'prepared') return { kind: 'excluded', reason: 'prepared' };
  if (receipt && receipt.state === 'cancelled') return { kind: 'excluded', reason: 'cancelled' };
  if (row.redirectTo !== undefined && row.redirectTo !== null) return { kind: 'target', class: 'stub' };
  if (row.status === STATUS_DELETED) return { kind: 'target', class: 'trash' };
  return { kind: 'target', class: 'live' };
}

const LIVE_FILTER = { redirectTo: null, status: { $ne: STATUS_DELETED } };
const OTHER_FILTER = { $or: [{ redirectTo: { $ne: null } }, { status: STATUS_DELETED }] };

/**
 * The live real Pages in stored-path binary order (an ancestor before its subtree: `/a`, `/a/`, `/a/b`), then the
 * trashed Pages and redirect stubs in `_id` order. One batch of at most 100 rows per call; the caller passes back the
 * cursor it got.
 */
export async function readMigrationBatch(crowi: Crowi, cursor: MigrationCursor): Promise<{ rows: readonly MigrationPageRow[]; next: MigrationCursor | null }> {
  const pages = crowi.model('Page').collection;
  if (cursor.phase === 'live') {
    const filter = cursor.afterPath === null ? LIVE_FILTER : { $and: [LIVE_FILTER, { path: { $gt: cursor.afterPath } }] };
    const rows = (await pages.find(filter, { readPreference: 'primary' }).sort({ path: 1 }).limit(MIGRATION_BATCH).toArray()) as unknown as MigrationPageRow[];
    if (rows.length === MIGRATION_BATCH) return { rows, next: { phase: 'live', afterPath: String(rows[rows.length - 1].path) } };
    return { rows, next: { phase: 'other', afterId: null } };
  }
  const filter = cursor.afterId === null ? OTHER_FILTER : { $and: [OTHER_FILTER, { _id: { $gt: cursor.afterId } }] };
  const rows = (await pages.find(filter, { readPreference: 'primary' }).sort({ _id: 1 }).limit(MIGRATION_BATCH).toArray()) as unknown as MigrationPageRow[];
  return { rows, next: rows.length === MIGRATION_BATCH ? { phase: 'other', afterId: rows[rows.length - 1]._id } : null };
}

export type MigrationCursor = { phase: 'live'; afterPath: string | null } | { phase: 'other'; afterId: Types.ObjectId | null };

/** Walk every stored Page the way `readMigrationBatch` orders them. */
export async function forEachMigrationRow(crowi: Crowi, visit: (row: MigrationPageRow) => Promise<void>): Promise<void> {
  let cursor: MigrationCursor | null = { phase: 'live', afterPath: null };
  while (cursor) {
    const batch = await readMigrationBatch(crowi, cursor);
    for (const row of batch.rows) await visit(row);
    cursor = batch.next;
  }
}

const TRASH_PREFIX = /^\/trash(\/|$)/;

/**
 * The path a Page's authorization is resolved under. A live Page and a stub use their own stored path. A trashed Page
 * keeps a stored authorization path that names a place outside the trash; without one it is the path a restore would
 * return it to, and a trashed Page whose path cannot be read back that way has none (a blocker).
 */
export function expectedAuthorizationPath(row: MigrationPageRow, cls: MigrationPageClass): string | null {
  const path = typeof row.path === 'string' ? row.path : null;
  if (path === null) return null;
  if (cls !== 'trash') return path;
  const stored = row.authorizationPath;
  if (typeof stored === 'string' && stored.startsWith('/') && !TRASH_PREFIX.test(stored)) return stored;
  if (!TRASH_PREFIX.test(path)) return null;
  const restored = path.replace(/^\/trash/, '') || '/';
  return restored.startsWith('/') ? restored : null;
}

/** Whether a migrated row is the top page `/`, which always points at the root policy. A trashed Page is never `/`. */
export const isTopMigrationPage = (cls: MigrationPageClass, authorizationPath: string): boolean => cls !== 'trash' && isTopPagePath(authorizationPath);

/** The `everyone` Role id the legacy PUBLIC grant maps to, or null when the bootstrap has not produced a usable one. */
export async function readEveryoneHex(crowi: Crowi): Promise<string | null> {
  const everyone = await readEveryoneRole(crowi);
  if (!everyone || everyone.membership !== 'implicit-all' || !everyone.protected || everyone.normalizedName !== 'everyone') return null;
  return hex(everyone._id);
}

/** The migration target of one row, from its raw ACL. */
export const legacyTargetOf = (row: MigrationPageRow, everyoneHex: string): LegacyAccessTarget => deriveLegacyAccessTarget(row as RawLegacyAcl, everyoneHex);

/** The verified binding digest of a head, or null when the head cannot be verified (null revision, incomplete or broken snapshot). */
export async function verifiedHeadDigest(crowi: Crowi, head: PolicySnapshotHead): Promise<string | null> {
  if (head.headRevision === null || !Number.isSafeInteger(head.authorizationEpoch) || head.authorizationEpoch < 1) return null;
  const bindings = await readVerifiedBindings(crowi, head);
  if (!bindings) return null;
  if (!isFollowsDefaultHead(head)) return canonicalizeBindings(bindings).digest;
  // It stands for the default: the owner's own `manage` on top of it is not a difference from the legacy ACL.
  const root = await readPolicySafe(crowi, () => readPolicyByScope(crowi, { kind: 'root' }));
  return root && root !== 'malformed' ? verifiedHeadDigest(crowi, root) : null;
}

/** A policy row read without letting a broken scope pair escape as an exception. */
export async function readPolicySafe(crowi: Crowi, read: () => Promise<PolicySnapshotHead | null>): Promise<PolicySnapshotHead | null | 'malformed'> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return 'malformed';
    throw err;
  }
}

// ---------------------------------------------------------------------------------------------
// Expected claims of one actor
// ---------------------------------------------------------------------------------------------

/**
 * The exact claims one actor should hold: every RESTRICTED Page the migration covers that lists the actor and is not
 * the actor's own. Reads at most 513 Pages so an actor over the cap is detected, never truncated into a valid set.
 */
export async function expectedClaimsOf(crowi: Crowi, actorId: Types.ObjectId): Promise<{ kind: 'ok'; pageIds: Types.ObjectId[] } | { kind: 'limit' }> {
  const rows = (await crowi
    .model('Page')
    .collection.find(
      { grant: 2, grantedUsers: actorId, creator: { $ne: actorId } },
      { projection: { _id: 1, creationReceipt: 1, redirectTo: 1, status: 1 }, readPreference: 'primary' },
    )
    .sort({ _id: 1 })
    .toArray()) as unknown as MigrationPageRow[];
  const pageIds: Types.ObjectId[] = [];
  for (const row of rows) {
    if (classifyMigrationRow(row).kind !== 'target') continue;
    pageIds.push(row._id);
    if (pageIds.length > MAX_CLAIMS) return { kind: 'limit' };
  }
  return { kind: 'ok', pageIds };
}

const sameIdSet = (a: readonly Types.ObjectId[], b: readonly Types.ObjectId[]): boolean => {
  if (a.length !== b.length) return false;
  const left = new Set(a.map(hex));
  return b.every((id) => left.has(hex(id)));
};

/**
 * Every actor the migration must look at, once each, in id order: users, actors with a state row, actors with a claim
 * row and ids that only a RESTRICTED Page lists (a user whose row is gone). Merged from four sorted streams so no list
 * of all actors is held.
 */
export async function forEachMigrationActor(crowi: Crowi, visit: (actorId: Types.ObjectId) => Promise<void>): Promise<void> {
  type Stream = {
    buffer: Types.ObjectId[];
    done: boolean;
    fetch: (after: Types.ObjectId | null) => Promise<{ items: readonly Types.ObjectId[]; next: Types.ObjectId | null }>;
    after: Types.ObjectId | null;
  };
  const users = crowi.model('User').collection;
  const pages = crowi.model('Page').collection;
  const streams: Stream[] = [
    {
      buffer: [],
      done: false,
      after: null,
      fetch: async (after) => {
        const rows = (await users
          .find(after ? { _id: { $gt: after } } : {}, { projection: { _id: 1 }, readPreference: 'primary' })
          .sort({ _id: 1 })
          .limit(MIGRATION_BATCH)
          .toArray()) as unknown as { _id: Types.ObjectId }[];
        return { items: rows.map((r) => r._id), next: rows.length === MIGRATION_BATCH ? rows[rows.length - 1]._id : null };
      },
    },
    {
      buffer: [],
      done: false,
      after: null,
      fetch: async (after) => {
        const page = await scanUserAuthorizationStates(crowi, { after, limit: MIGRATION_BATCH });
        return { items: page.items.map((item) => item.snapshot.userId), next: page.next };
      },
    },
    { buffer: [], done: false, after: null, fetch: (after) => scanPageLinkClaimActors(crowi, { after, limit: MIGRATION_BATCH }) },
    {
      buffer: [],
      done: false,
      after: null,
      fetch: async (after) => {
        const rows = (await pages
          .aggregate(
            [
              { $match: { grant: 2 } },
              { $unwind: '$grantedUsers' },
              { $group: { _id: '$grantedUsers' } },
              ...(after ? [{ $match: { _id: { $gt: after } } }] : []),
              { $sort: { _id: 1 } },
              { $limit: MIGRATION_BATCH },
            ],
            { readPreference: 'primary' },
          )
          .toArray()) as unknown as { _id: unknown }[];
        const items = rows.map((r) => r._id).filter((id): id is Types.ObjectId => isObjectId(id));
        return { items, next: rows.length === MIGRATION_BATCH && items.length > 0 ? items[items.length - 1] : null };
      },
    },
  ];
  const head = async (stream: Stream): Promise<Types.ObjectId | null> => {
    while (stream.buffer.length === 0 && !stream.done) {
      const page = await stream.fetch(stream.after);
      stream.buffer.push(...page.items);
      stream.after = page.next;
      if (page.next === null) stream.done = true;
    }
    return stream.buffer[0] ?? null;
  };
  for (;;) {
    let smallest: Types.ObjectId | null = null;
    for (const stream of streams) {
      const id = await head(stream);
      if (id && (!smallest || hex(id) < hex(smallest))) smallest = id;
    }
    if (!smallest) return;
    const key = hex(smallest);
    for (const stream of streams) while (stream.buffer.length > 0 && hex(stream.buffer[0]) === key) stream.buffer.shift();
    await visit(smallest);
  }
}

// ---------------------------------------------------------------------------------------------
// Digests
// ---------------------------------------------------------------------------------------------

const SOURCE_FIELDS = [
  'path',
  'authorizationPath',
  'status',
  'redirectTo',
  'creator',
  'grant',
  'grantedUsers',
  'revision',
  'currentRevision',
  'contentType',
  'collabLifecycleVersion',
] as const;

/** A stored value as a canonical JSON fragment: ids as hex, dates as ISO, arrays in order, absence distinct from null. */
const encodeRaw = (present: boolean, value: unknown): unknown => {
  if (!present) return ['absent'];
  const encode = (v: unknown): unknown => {
    if (v === null || v === undefined) return null;
    if (isObjectId(v)) return ['id', hex(v)];
    if (v instanceof Date) return ['date', v.toISOString()];
    if (Array.isArray(v)) return v.map(encode);
    if (typeof v === 'object') return ['object', JSON.stringify(v)];
    return v;
  };
  return ['present', encode(value)];
};

const updatedAtOf = (row: MigrationPageRow): Date | null => (row.updatedAt instanceof Date ? row.updatedAt : null);

// ---------------------------------------------------------------------------------------------
// R-1: the reconciliation
// ---------------------------------------------------------------------------------------------

type ReconcileState = {
  differences: DifferenceCollector;
  source: Hash;
  target: Hash;
  claims: Hash;
  pageCount: number;
  maxUpdatedAt: Date | null;
  managerless: Set<string>;
  dormant: Set<string>;
};

async function checkPage(crowi: Crowi, state: ReconcileState, row: MigrationPageRow, everyoneHex: string): Promise<void> {
  const id = hex(row._id);
  const classified = classifyMigrationRow(row);
  if (classified.kind === 'malformed') {
    state.differences.add('malformed', id);
    return;
  }
  if (classified.kind === 'excluded') {
    if (classified.reason === 'prepared') state.differences.add('pending', id);
    return;
  }
  const cls = classified.class;
  state.pageCount += 1;
  const updatedAt = updatedAtOf(row);
  if (updatedAt && (!state.maxUpdatedAt || updatedAt > state.maxUpdatedAt)) state.maxUpdatedAt = updatedAt;
  state.source.update(
    JSON.stringify([id, cls, ...SOURCE_FIELDS.map((field) => encodeRaw(Object.hasOwn(row, field), (row as Record<string, unknown>)[field]))]),
  );

  if ((row.accessPolicyTransition ?? null) !== null || (row.historyTransition ?? null) !== null) state.differences.add('pending', id);

  const target = legacyTargetOf(row, everyoneHex);
  if (target.kind !== 'ok') {
    state.differences.add(target.code === 'binding-limit' ? 'limit' : 'malformed', id);
    return;
  }
  for (const userHex of target.userIds) state.dormant.add(userHex);

  const authorizationPath = expectedAuthorizationPath(row, cls);
  if (authorizationPath === null) {
    state.differences.add('malformed', id);
    return;
  }
  // `/` follows the root policy whatever its bindings are, so only a public `/` can migrate without changing who reads it.
  const top = isTopMigrationPage(cls, authorizationPath);
  if (top && !isLegacyPublicGrant(row.grant)) {
    state.differences.add('top-page-not-public', id);
    return;
  }

  const pointer = row.effectiveAccessPolicyId;
  const generation = row.accessGeneration;
  if (!isObjectId(pointer)) {
    state.differences.add('pointer', id);
    state.target.update(JSON.stringify([id, null]));
    return;
  }
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 0) state.differences.add('pointer', id);
  if (row.authorizationPath !== authorizationPath) state.differences.add('topology', id);

  const head = await readPolicySafe(crowi, () => readCurrentPolicy(crowi, pointer));
  if (head === 'malformed' || head === null) {
    state.differences.add(head === null ? 'pointer' : 'malformed', id);
    return;
  }
  const digest = await verifiedHeadDigest(crowi, head);
  if (digest === null) {
    state.differences.add('malformed', id);
    return;
  }
  if (!top && digest !== target.digest) state.differences.add('binding', id);
  state.target.update(JSON.stringify([id, hex(pointer), generation ?? null, hex(head._id), head.headRevision, head.authorizationEpoch, digest]));

  // Topology: `/` points at the root, a live Page with its own page-scope policy at it, any other live Page at the nearest anchor. A
  // trashed Page or a stub keeps whatever equivalent policy it names (the binding check above covers it).
  if (top) {
    if (head.scopeKey !== 'root') state.differences.add('topology', id);
  } else if (cls === 'live') {
    const own = await readPolicySafe(crowi, () => readPolicyByScope(crowi, { kind: 'page', anchorPageId: row._id }));
    if (own === 'malformed') {
      state.differences.add('malformed', id);
      return;
    }
    if (own) {
      if (!own._id.equals(pointer)) state.differences.add('topology', id);
    } else {
      const anchor = await resolveNearestAnchor(crowi, authorizationPath, { ignoreAnchorPageIds: [id] });
      if (anchor.kind !== 'ok' || !anchor.anchor.policy._id.equals(pointer)) state.differences.add('topology', id);
    }
  }
  if (head.anchorPageId?.equals(row._id) && digest === target.digest) {
    const bindings = (await readVerifiedBindings(crowi, head)) ?? [];
    if ((await computeActionableManagers(crowi, bindings)).length === 0) state.managerless.add(id);
  }
}

/** One actor: the claim set against the Pages that list it, its reservations and its relation rows. */
export async function checkActor(crowi: Crowi, actorId: Types.ObjectId, differences: DifferenceCollector, claimsDigest: Hash | null): Promise<void> {
  const id = hex(actorId);
  const state: UserAuthorizationSnapshot = await readUserAuthorizationState(crowi, actorId);
  // Under model authority the claims are the source: retiring or adding one never writes the legacy `grantedUsers`.
  if (readRequestAuthority(crowi).mode !== 'model') {
    const expected = await expectedClaimsOf(crowi, actorId);
    if (expected.kind === 'limit') differences.add('limit', id);
    else if (
      !sameIdSet(
        state.claims.map((c) => c.pageId),
        expected.pageIds,
      )
    )
      differences.add('claim', id);
  }
  const relation = await checkPageLinkClaimRelations(crowi, state);
  if (relation.blocked > 0 || relation.repairable > 0) differences.add('relation', id);
  claimsDigest?.update(
    JSON.stringify([id, state.generation, state.claims.map((c) => hex(c.pageId)).sort(), relation.blocked === 0 && relation.repairable === 0]),
  );
}

async function countPendingReservations(crowi: Crowi, differences: DifferenceCollector, digest: Hash | null): Promise<number> {
  let total = 0;
  let after: Types.ObjectId | null = null;
  do {
    const page = await scanUserAuthorizationStates(crowi, { after, limit: MIGRATION_BATCH });
    for (const item of page.items) {
      if (item.claimReservations > 0) {
        total += item.claimReservations;
        differences.add('pending', hex(item.snapshot.userId), item.claimReservations);
      }
      digest?.update(JSON.stringify(['reservations', hex(item.snapshot.userId), item.claimReservations]));
    }
    after = page.next;
  } while (after);
  return total;
}

/** Snapshots no head names: an interrupted producer left them. Counted, never a blocker by themselves. */
async function countOrphanSnapshots(crowi: Crowi): Promise<{ orphans: number; brokenHeads: string[] }> {
  const referenced = new Set<string>();
  const brokenHeads: string[] = [];
  let after: Types.ObjectId | undefined;
  do {
    const page = await scanPolicyHeadsForInventory(crowi, { after, limit: MIGRATION_BATCH });
    for (const head of page.items) {
      if (head.headRevision === null) continue;
      referenced.add(`${hex(head._id)}:${head.headRevision}`);
      const manifest = await readSnapshotManifest(crowi, { policyId: head._id, policyRevision: head.headRevision });
      if (!manifest || manifest.state !== 'complete') brokenHeads.push(hex(head._id));
    }
    after = page.next ?? undefined;
  } while (after);
  let orphans = 0;
  let cursor: Types.ObjectId | null = null;
  do {
    const page = await scanSnapshotManifests(crowi, { after: cursor, limit: MIGRATION_BATCH });
    for (const manifest of page.items) if (!referenced.has(`${hex(manifest.policyId)}:${manifest.policyRevision}`)) orphans += 1;
    cursor = page.next;
  } while (cursor);
  return { orphans, brokenHeads };
}

const PENDING_CATEGORIES = [
  'stale-marker',
  'expired-operation',
  'marker-value-diverged',
  'recovery-required-operation',
  'pending-creation',
  'held-search-work',
  'pointer-gate',
  'malformed-marker-evidence',
] as const;

export type CutoverPendingReport = Readonly<{
  total: number;
  counts: Readonly<Record<(typeof PENDING_CATEGORIES)[number] | 'claim-reservation' | 'pending-operation' | 'history-operation', number>>;
}>;

/**
 * P: what must be resolved before the authority can change: every recovery category the inventory lists (counted over
 * the whole collection, never its 200-row display cut), every pending authorization operation, every unfinished
 * history operation and every claim reservation. Read-only.
 */
export async function inspectCutoverPending(crowi: Crowi, differences: DifferenceCollector = new DifferenceCollector()): Promise<CutoverPendingReport> {
  return inspectPending(crowi, differences);
}

/**
 * The same inventory for a resuming data import, leaving out only the rows its current step verified as its own
 * half-finished creation, by exact id. Every other pending, failed or broken row still counts.
 */
export async function inspectImportResumePending(crowi: Crowi, context: ImportResumeReadContext, owned: ImportResumeOwnedRows): Promise<CutoverPendingReport> {
  await readImportResumeReadContext(context);
  return inspectPending(crowi, new DifferenceCollector(), owned);
}

async function inspectPending(crowi: Crowi, differences: DifferenceCollector, owned?: ImportResumeOwnedRows): Promise<CutoverPendingReport> {
  const pages = new Set(owned?.pageIds ?? []);
  const operations = new Set(owned?.operationIds ?? []);
  const report = await buildRecoveryReport(crowi, {
    exclude: (category, id) => (category === 'pending-creation' ? pages.has(id) : operations.has(id)),
  });
  const counts: Record<string, number> = {};
  let total = 0;
  for (const category of PENDING_CATEGORIES) {
    const value = report.categories[category].total;
    counts[category] = value;
    total += value;
    if (value > 0) differences.add('pending', null, value);
  }

  let pendingOperations = 0;
  let after: Parameters<typeof findExpiredPendingOperations>[1]['after'] = null;
  do {
    const page = await findExpiredPendingOperations(crowi, { after, limit: MIGRATION_BATCH, now: new Date(8.64e15) });
    const counted = page.items.filter((operation) => !operations.has(hex(operation._id)));
    pendingOperations += counted.length;
    for (const operation of counted) differences.add('pending', hex(operation._id));
    after = page.next;
  } while (after);
  counts['pending-operation'] = pendingOperations;
  total += pendingOperations;

  const historyOperations = await crowi.model('PageHistoryOperation').countDocuments({ result: null }).read('primary').exec();
  counts['history-operation'] = historyOperations;
  total += historyOperations;
  if (historyOperations > 0) differences.add('pending', null, historyOperations);

  const reservations = await countPendingReservations(crowi, differences, null);
  counts['claim-reservation'] = reservations;
  total += reservations;
  return Object.freeze({ total, counts: Object.freeze(counts) as CutoverPendingReport['counts'] });
}

/**
 * R-1: whether the database is exactly the migrated state of the legacy ACLs it holds. Read-only. A pointer that is
 * merely set, or a grant count that merely matches, is not agreement: every covered Page must point at a verified head
 * whose bindings are the legacy target, along the inheritance topology, with its authorization path and generation;
 * every actor must hold exactly its claims with relation rows that agree; nothing may be pending. Unreferenced snapshots
 * and Pages kept with dormant or no active managers are reported apart and are not differences.
 */
export async function reconcileLegacyAccess(crowi: Crowi): Promise<CutoverReconciliation> {
  const differences = new DifferenceCollector();
  const startedAt = new Date();
  const state: ReconcileState = {
    differences,
    source: createHash('sha256'),
    target: createHash('sha256'),
    claims: createHash('sha256'),
    pageCount: 0,
    maxUpdatedAt: null,
    managerless: new Set(),
    dormant: new Set(),
  };

  const everyoneHex = await readEveryoneHex(crowi);
  if (everyoneHex === null) differences.add('malformed', 'everyone');
  const root = await readPolicySafe(crowi, () => readPolicyByScope(crowi, { kind: 'root' }));
  if (root === null || root === 'malformed') differences.add('malformed', 'root');
  else state.target.update(JSON.stringify(['root', hex(root._id), root.headRevision, root.authorizationEpoch, await verifiedHeadDigest(crowi, root)]));

  if (everyoneHex !== null) await forEachMigrationRow(crowi, (row) => checkPage(crowi, state, row, everyoneHex));
  await forEachMigrationActor(crowi, (actorId) => checkActor(crowi, actorId, differences, state.claims));
  await inspectCutoverPending(crowi, differences);
  await countPendingReservations(crowi, new DifferenceCollector(), state.claims);
  const { orphans, brokenHeads } = await countOrphanSnapshots(crowi);
  for (const policyId of brokenHeads) differences.add('malformed', policyId);

  // Users the migrated bindings and claims name who cannot act now: kept as they are, counted apart.
  let dormantPrincipals = 0;
  const dormantIds = [...state.dormant];
  for (let i = 0; i < dormantIds.length; i += MIGRATION_BATCH) {
    const ids = dormantIds.slice(i, i + MIGRATION_BATCH).map((value) => new Types.ObjectId(value));
    const active = new Set((await findActiveUserIdsPrimary(crowi, { ids, limit: ids.length })).map(hex));
    dormantPrincipals += ids.filter((value) => !active.has(hex(value))).length;
  }

  return {
    counts: { ...differences.counts },
    samples: Object.freeze([...differences.samples]),
    source: Object.freeze({ startedAt, maxUpdatedAt: state.maxUpdatedAt, pageCount: state.pageCount, aclDigest: state.source.digest('hex') }),
    target: Object.freeze({ policyDigest: state.target.digest('hex'), claimDigest: state.claims.digest('hex') }),
    orphanSnapshots: orphans,
    retained: { dormantPrincipals, managerlessPages: state.managerless.size },
  };
}

/** Whether a reconciliation found nothing to fix. Retained items and orphan snapshots are not differences. */
export const isReconciliationClean = (result: CutoverReconciliation): boolean => Object.values(result.counts).every((count) => count === 0);

/** Whether two reconciliations read the same source and the same target. */
export const sameObservation = (a: CutoverReconciliation, b: CutoverReconciliation): boolean =>
  a.source.aclDigest === b.source.aclDigest &&
  a.source.pageCount === b.source.pageCount &&
  (a.source.maxUpdatedAt?.getTime() ?? null) === (b.source.maxUpdatedAt?.getTime() ?? null) &&
  a.target.policyDigest === b.target.policyDigest &&
  a.target.claimDigest === b.target.claimDigest;

/**
 * R-4, the real `CUTOVER_READINESS.check`. Frozen: the recorded evidence is complete, taken at this frozen version
 * after the index barrier, nothing is pending, a fresh reconciliation is clean and read the same source and target the
 * evidence recorded, and the active search backend is the one the evidence's barrier ran against. Model: the arm is on
 * and the search backend is usable; the legacy ACLs are no longer compared. Writes nothing; any failure is `false`.
 */
export async function checkCutoverReadiness(crowi: Crowi): Promise<boolean> {
  try {
    const { cutover, arms } = await readActivationAndCutover(crowi);
    if (cutover.mode === 'model') return arms['model-authority'] && (await inspectCutoverSearchConfiguration(crowi)).kind !== 'blocked';
    if (cutover.mode !== 'frozen') return false;
    const evidence = cutover.evidence;
    if (!evidence || !evidence.complete || !evidence.afterIndexZero || evidence.frozenVersion !== cutover.version || !evidence.index) return false;
    if ((await inspectCutoverPending(crowi)).total > 0) return false;
    const fresh = await reconcileLegacyAccess(crowi);
    if (!isReconciliationClean(fresh)) return false;
    const recorded = { ...fresh, source: evidence.source, target: evidence.target };
    if (!sameObservation(recorded, fresh)) return false;
    return await matchesSearchReceipt(crowi, evidence.index);
  } catch {
    return false;
  }
}
