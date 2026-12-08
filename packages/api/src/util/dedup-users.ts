/**
 * feature-user-identity-uniqueness §c / §e — minimal user merge + reference
 * reassign, used by the `user-unique-prepare` preflight migration to resolve
 * existing duplicate users before the plain unique indexes are built.
 *
 * This is the *minimal* merge (uniqueness spec §2 "案2A"): just enough to
 * reassign every ownership reference from a losing duplicate onto the surviving
 * one and delete the loser. The full operator-facing `crowi-admin user merge`
 * tool (uniqueness spec §e) is a separate task and not built here, but the
 * reference-reassign set is the same so this routine is the shared core.
 *
 * The reassign set is the full collection/field set that had to be fixed by
 * hand during the 2026-05 incident (uniqueness spec §c):
 *
 *   pages.creator, pages.lastUpdateUser                       (scalar)
 *   pages.grantedUsers[], pages.liker[], pages.seenUsers[]    (array; the
 *     latter two are legacy v1 fields left untouched here — see
 *     feature-page-relations-collections D-6)
 *   revisions.author, revisions.savedBy                       (scalar)
 *   revisions.contributors[]                                  (array)
 *   comments.creator, bookmarks.user, attachments.creator,
 *   shares.creator, watchers.user, activities.user,
 *   notifications.user, updateposts.creator,
 *   likes.user, seens.user                                    (scalar)
 *
 * Array fields use `$addToSet(to)` then `$pull(from)` so the surviving id
 * appears at most once. `bookmarks` carries a unique `{ page, user }` index, so
 * a losing user's bookmark of a page the survivor already bookmarked would
 * collide on reassign — those losing rows are deleted first.
 *
 * Operations on every collection but `pages` run on the raw mongo driver
 * (`db.collection(...)`) rather than Mongoose models so this works uniformly
 * across every collection (some of which aren't registered as models in every
 * context) and stays close to the shape a future PostgreSQL port would take.
 * The `pages` fields are rewritten one Page at a time through this module's own
 * Page write site: each changed field is replaced whole, pinned to the value it
 * was read with and to both transition markers being null, so the Page view can
 * stay closed and a Page in a transition is never rewritten under its owner.
 *
 * A merge runs only while the cutover is still legacy or compare, and never for
 * a user the authorization model already names (Role memberships, link claims,
 * a direct user binding on a current policy): this merge only rewrites legacy
 * references, so it cannot carry those over. Both checks run before the first
 * write of the merge, the bookmark/like/seen conflict cleanup included.
 */
import type { mongo, Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { MigrationLogger } from 'src/migration/types';
import { CutoverError, readCutoverState } from 'src/models/authorization-activation-state';
import { principalKeyOf } from 'src/models/page-access-canonical';
import { readPolicyHeadsByPrincipals } from 'src/models/page-access-policy';
import { acquirePageWriteSite } from 'src/models/page-write-site';
import { readUserAuthorizationState } from 'src/models/user-authorization-state';

type Db = mongo.Db;
type ObjectId = mongo.ObjectId;

/** A scalar (`$set`) reference: one field on one collection holding a single user id. */
interface ScalarRef {
  collection: string;
  field: string;
}

/** An array (`$addToSet`/`$pull`) reference: a field holding a list of user ids. */
interface ArrayRef {
  collection: string;
  field: string;
}

/** The scalar user references outside `pages`, rewritten in bulk on the raw driver. */
const OTHER_SCALAR_USER_REFS: readonly ScalarRef[] = [
  { collection: 'revisions', field: 'author' },
  { collection: 'revisions', field: 'savedBy' },
  { collection: 'comments', field: 'creator' },
  // `bookmarks.user` / `likes.user` / `seens.user`: the compound-unique
  // conflict (a page both users already like/bookmark/have-seen) is
  // resolved first by UNIQUE_PER_USER_REFS below; the remaining
  // non-conflicting rows reassign here like any other scalar.
  { collection: 'bookmarks', field: 'user' },
  { collection: 'likes', field: 'user' },
  { collection: 'seens', field: 'user' },
  { collection: 'attachments', field: 'creator' },
  { collection: 'shares', field: 'creator' },
  { collection: 'watchers', field: 'user' },
  { collection: 'activities', field: 'user' },
  { collection: 'notifications', field: 'user' },
  { collection: 'updateposts', field: 'creator' },
];

/** The array user references outside `pages`. */
const OTHER_ARRAY_USER_REFS: readonly ArrayRef[] = [{ collection: 'revisions', field: 'contributors' }];

/** The user-valued Page fields: a finite table, rewritten one Page at a time through the Page write site. */
const PAGE_SCALAR_FIELDS = ['creator', 'lastUpdateUser'] as const;
const PAGE_ARRAY_FIELDS = ['grantedUsers', 'liker', 'seenUsers'] as const;

/**
 * The full scalar reference set (uniqueness spec §c). `from` is matched by
 * exact equality; reassigned to `to`.
 */
export const SCALAR_USER_REFS: readonly ScalarRef[] = [...PAGE_SCALAR_FIELDS.map((field) => ({ collection: 'pages', field })), ...OTHER_SCALAR_USER_REFS];

/** The full array reference set (uniqueness spec §c). */
export const ARRAY_USER_REFS: readonly ArrayRef[] = [...PAGE_ARRAY_FIELDS.map((field) => ({ collection: 'pages', field })), ...OTHER_ARRAY_USER_REFS];

/**
 * Collections with a unique `{ page, user }` index where reassigning a
 * losing user's row onto the survivor could collide with an existing survivor
 * row. Those losing rows are deleted before the generic scalar reassign so the
 * `$set` never trips the compound unique index. `bookmarks` was the only such
 * collection in the original §c set; `likes` / `seens` (feature-page-relations-collections
 * D-6) share the same `{ page, user }` shape and collision risk.
 */
export const UNIQUE_PER_USER_REFS: readonly { collection: string; userField: string }[] = [
  { collection: 'bookmarks', userField: 'user' },
  { collection: 'likes', userField: 'user' },
  { collection: 'seens', userField: 'user' },
];

export interface ReassignResult {
  /** Per-collection.field count of documents updated (scalar + array). */
  reassigned: Record<string, number>;
  /** Rows deleted to avoid a compound-unique collision (e.g. duplicate bookmarks). */
  deletedConflicting: number;
}

const pageWriter = acquirePageWriteSite('util/dedup-users.ts#reassignPageUserReferences');

const PAGE_FIELDS: readonly string[] = [...PAGE_SCALAR_FIELDS, ...PAGE_ARRAY_FIELDS];

const PAGE_BATCH = 100;

const sameId = (a: unknown, b: ObjectId): boolean => a != null && String(a) === String(b);

/**
 * The fields of one Page that name `from`, each with the whole value it should hold instead: a scalar becomes `to`,
 * an array loses `from` and gains `to` once (the order the old `$addToSet` + `$pull` pair left it in). A field
 * holding `from` in a shape neither rule covers is reported, not rewritten.
 */
function pageReplacement(row: Record<string, unknown>, from: ObjectId, to: ObjectId): { set: Record<string, unknown>; malformed: boolean } {
  const set: Record<string, unknown> = {};
  let malformed = false;
  for (const field of PAGE_SCALAR_FIELDS) {
    if (sameId(row[field], from)) set[field] = to;
  }
  for (const field of PAGE_ARRAY_FIELDS) {
    const value = row[field];
    if (value === undefined || value === null) continue;
    if (!Array.isArray(value)) {
      if (sameId(value, from)) malformed = true;
      continue;
    }
    if (!value.some((item) => sameId(item, from))) continue;
    const next = value.filter((item) => !sameId(item, from));
    if (!next.some((item) => sameId(item, to))) next.push(to);
    set[field] = next;
  }
  return { set, malformed };
}

/** Rewrite every Page that names `from`, one row at a time; returns the per-field counts and the rows left as they were. */
async function reassignPageUserReferences(crowi: Crowi, db: Db, from: ObjectId, to: ObjectId): Promise<{ counts: Record<string, number>; left: number }> {
  const pages = db.collection('pages');
  const references = { $or: PAGE_FIELDS.map((field) => ({ [field]: from })) };
  const counts: Record<string, number> = {};
  let left = 0;
  let after: ObjectId | null = null;
  for (;;) {
    const filter: Record<string, unknown> = after ? { $and: [references, { _id: { $gt: after } }] } : references;
    const projection = Object.fromEntries([['_id', 1], ...PAGE_FIELDS.map((field) => [field, 1])]);
    const rows = (await pages.find(filter, { projection, readPreference: 'primary' }).sort({ _id: 1 }).limit(PAGE_BATCH).toArray()) as Record<
      string,
      unknown
    >[];
    if (rows.length === 0) break;
    for (const row of rows) {
      const { set, malformed } = pageReplacement(row, from, to);
      const changed = Object.keys(set);
      if (changed.length === 0) {
        if (malformed) left += 1;
        continue;
      }
      const casFilter: Record<string, unknown> = { _id: row._id, accessPolicyTransition: null, historyTransition: null };
      for (const field of changed) casFilter[field] = { $eq: row[field] };
      const written = await pageWriter.updateOne(crowi, casFilter, { $set: set });
      if (written.matchedCount !== 1 || malformed) {
        left += 1;
        if (written.matchedCount !== 1) continue;
      }
      for (const field of changed) counts[`pages.${field}`] = (counts[`pages.${field}`] ?? 0) + 1;
    }
    after = rows[rows.length - 1]._id as ObjectId;
  }
  return { counts, left };
}

/**
 * Reassign every ownership reference from `from` to `to`. Does not touch the
 * `users` collection itself (the caller deletes/keeps the user docs). Pure data
 * movement — safe to call repeatedly (idempotent: a second run finds no `from`
 * references left). Throws when a Page could not be rewritten (in a transition,
 * or holding `from` in a shape it cannot replace), so the caller never deletes a
 * user a Page still names.
 */
export async function reassignUserReferences(crowi: Crowi, db: Db, from: ObjectId, to: ObjectId, logger?: MigrationLogger): Promise<ReassignResult> {
  const reassigned: Record<string, number> = {};
  let deletedConflicting = 0;

  // 1. Resolve compound-unique collisions first (delete losing rows that would
  //    collide with an existing survivor row on reassign). For bookmarks the
  //    unique key is { page, user }: delete a `from` bookmark whose page the
  //    `to` user already bookmarks.
  for (const { collection, userField } of UNIQUE_PER_USER_REFS) {
    const col = db.collection(collection);
    const fromRows = await col.find({ [userField]: from }).toArray();
    for (const row of fromRows) {
      const page = (row as Record<string, unknown>).page;
      const survivorHas = await col.findOne({ page, [userField]: to });
      if (survivorHas) {
        await col.deleteOne({ _id: (row as { _id: unknown })._id } as Record<string, unknown>);
        deletedConflicting += 1;
      }
    }
  }

  // 2. Scalar references: `$set` field = to where field = from. The Page fields go through the Page site below.
  for (const { collection, field } of OTHER_SCALAR_USER_REFS) {
    const res = await db.collection(collection).updateMany({ [field]: from }, { $set: { [field]: to } });
    const n = res.modifiedCount ?? 0;
    if (n > 0) reassigned[`${collection}.${field}`] = n;
  }

  // 3. Array references: add the survivor, then remove the loser. `$addToSet`
  //    keeps the survivor unique; doing it before `$pull` means a doc that had
  //    only `from` still ends up with `to`.
  for (const { collection, field } of OTHER_ARRAY_USER_REFS) {
    const col = db.collection(collection);
    const added = await col.updateMany({ [field]: from }, { $addToSet: { [field]: to } });
    const pulled = await col.updateMany({ [field]: from }, { $pull: { [field]: from } } as Record<string, unknown>);
    const n = Math.max(added.modifiedCount ?? 0, pulled.modifiedCount ?? 0);
    if (n > 0) reassigned[`${collection}.${field}`] = n;
  }

  const pageResult = await reassignPageUserReferences(crowi, db, from, to);
  for (const [key, n] of Object.entries(pageResult.counts)) reassigned[key] = n;
  if (pageResult.left > 0) {
    throw new Error(`reassignUserReferences: ${pageResult.left} page(s) still name the merged user (in a transition or malformed); resolve them and run again`);
  }

  logger?.debug(`reassignUserReferences: ${from} -> ${to}`, reassigned, { deletedConflicting });
  return { reassigned, deletedConflicting };
}

/**
 * Refuse a merge the legacy reference rewrite cannot express: any cutover past compare, or a user to be merged away
 * that the authorization model already names. Read-only; runs before the first write of the merge.
 */
async function assertLegacyMergeAllowed(crowi: Crowi, groups: readonly MergeGroup[]): Promise<void> {
  const { mode } = await readCutoverState(crowi);
  if (mode !== 'legacy' && mode !== 'compare') throw new CutoverError('authorization-frozen', { reason: 'user-merge-needs-legacy-authority' });
  const named: string[] = [];
  for (const group of groups) {
    for (const userId of group.remove) {
      const id = userId as unknown as Types.ObjectId;
      const state = await readUserAuthorizationState(crowi, id);
      const bound = await readPolicyHeadsByPrincipals(crowi, {
        principalKeys: [principalKeyOf({ principalType: 'user', principalId: String(userId) })],
        limit: 1,
      });
      if (state.roleIds.length > 0 || state.claims.length > 0 || bound.items.length > 0) named.push(String(userId));
    }
  }
  if (named.length > 0) throw new CutoverError('rbac-user-merge-unsupported', { ids: named, counts: { users: named.length } });
}

/** A single duplicate group: the user kept plus the users merged away. */
export interface MergeGroup {
  keep: ObjectId;
  remove: ObjectId[];
}

export interface DedupResult {
  groupsMerged: number;
  usersRemoved: number;
  reassigned: Record<string, number>;
  deletedConflicting: number;
}

/**
 * Merge each group: reassign every removed user's references onto `keep`, then
 * delete the removed user docs. `dryRun` reports the would-be effect without
 * writing.
 */
export async function mergeUserGroups(
  crowi: Crowi,
  db: Db,
  groups: readonly MergeGroup[],
  opts: { dryRun: boolean; logger?: MigrationLogger },
): Promise<DedupResult> {
  const reassigned: Record<string, number> = {};
  let usersRemoved = 0;
  let deletedConflicting = 0;
  let groupsMerged = 0;

  if (groups.some((group) => group.remove.length > 0)) await assertLegacyMergeAllowed(crowi, groups);

  for (const group of groups) {
    if (group.remove.length === 0) continue;
    groupsMerged += 1;
    if (opts.dryRun) {
      usersRemoved += group.remove.length;
      continue;
    }
    for (const from of group.remove) {
      const result = await reassignUserReferences(crowi, db, from, group.keep, opts.logger);
      for (const [key, n] of Object.entries(result.reassigned)) {
        reassigned[key] = (reassigned[key] ?? 0) + n;
      }
      deletedConflicting += result.deletedConflicting;
      await db.collection('users').deleteOne({ _id: from } as Record<string, unknown>);
      usersRemoved += 1;
    }
  }

  return { groupsMerged, usersRemoved, reassigned, deletedConflicting };
}

/**
 * The policy for choosing which user in a duplicate group survives
 * (uniqueness spec §c): keep the one with the most content, breaking ties by
 * oldest `createdAt`. "Content" is approximated by the number of pages the user
 * created — the dominant signal in the incident and cheap to count.
 *
 * Returns the group with `keep` set to the winner and `remove` to the rest.
 */
export async function chooseSurvivor(db: Db, candidateIds: readonly ObjectId[]): Promise<MergeGroup> {
  if (candidateIds.length === 0) throw new Error('chooseSurvivor: empty candidate set');

  const users = await db
    .collection('users')
    .find({ _id: { $in: candidateIds as ObjectId[] } })
    .toArray();
  const pages = db.collection('pages');

  const scored = await Promise.all(
    users.map(async (u) => {
      const id = (u as { _id: ObjectId })._id;
      const createdAt = (u as { createdAt?: Date }).createdAt ?? new Date(0);
      const pageCount = await pages.countDocuments({ creator: id });
      return { id, createdAt, pageCount };
    }),
  );

  scored.sort((a, b) => {
    if (b.pageCount !== a.pageCount) return b.pageCount - a.pageCount; // most content first
    return a.createdAt.getTime() - b.createdAt.getTime(); // then oldest first
  });

  const [winner, ...losers] = scored;
  return { keep: winner.id, remove: losers.map((l) => l.id) };
}
