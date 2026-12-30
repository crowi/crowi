import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { guarded, isObjectId } from 'src/models/authorization-model-support';
import type { RevisionDocument } from 'src/models/revision';
import type { PageVersionEvidence } from '../page-authorization-evaluator';
import { getActivationSnapshot } from './activation-snapshot';

/**
 * Which Revisions a reader may return, given the Page version evidence it was authorized on. A committed
 * Revision (no `authorizationStage`) is reachable; a staged one only while it is one of the two canonical
 * pointers of that very evidence and its stage names the same Page with a well-formed shape. A losing writer's
 * candidate therefore never shows up anywhere — list, body, artifact, comment reference — and a candidate that
 * becomes canonical only in a later snapshot is not returned to a reader authorized on an earlier one.
 *
 * Every query here pins `page` to the authorized Page and reads the primary. Nothing here reads the Page or
 * builds evidence: the caller passes the evidence its authorization returned (or, for the revision list, the
 * Page id and canonical pointers its authorizer took from that evidence, which the Mongoose repository turns
 * into ObjectIds for `revisionReachabilityClauseFor`), and an id-only lookup does not exist. Body and metadata are
 * read only after the owner was authorized.
 *
 * Every reader here runs under the boot-time activation snapshot the writers use, and refuses before its first
 * query when that snapshot is not loaded — a process that skipped the boot step neither reads nor writes Revisions.
 */

const canonicalPointers = (evidence: Readonly<PageVersionEvidence>): Types.ObjectId[] =>
  [evidence.revision, evidence.currentRevision].filter((id): id is Types.ObjectId => id !== null);

/**
 * Refuse a Revision reader before its first query when the boot-time activation snapshot is not loaded. Readers
 * that compose `revisionReachabilityClause` into their own query call this at their entry; the helpers below do it
 * themselves.
 */
export function requireRevisionReaderSnapshot(crowi: Crowi): void {
  getActivationSnapshot(crowi);
}

export type RevisionStageShape = { id: Types.ObjectId; pageId: Types.ObjectId; accessVectorDigest: string; importCreationId?: Types.ObjectId };

/** The stage of a row: absent, well formed, or corrupt (null, wrong types, missing parts). */
export function revisionStageOf(row: { authorizationStage?: unknown }): { kind: 'absent' } | { kind: 'ok'; stage: RevisionStageShape } | { kind: 'corrupt' } {
  if (!Object.hasOwn(row, 'authorizationStage') || row.authorizationStage === undefined) return { kind: 'absent' };
  const stage = row.authorizationStage as Partial<Record<keyof RevisionStageShape, unknown>> | null;
  if (!stage || !isObjectId(stage.id) || !isObjectId(stage.pageId) || typeof stage.accessVectorDigest !== 'string') return { kind: 'corrupt' };
  return { kind: 'ok', stage: stage as RevisionStageShape };
}

/** The query clause of reachability, to be combined with `page: pageId`. */
export function revisionReachabilityClauseFor(pageId: Types.ObjectId, canonical: readonly Types.ObjectId[]): Record<string, unknown> {
  return {
    $or: [
      { authorizationStage: { $exists: false } },
      {
        _id: { $in: canonical },
        'authorizationStage.id': { $type: 'objectId' },
        'authorizationStage.pageId': pageId,
        'authorizationStage.accessVectorDigest': { $type: 'string' },
      },
    ],
  };
}

/** The query clause of reachability, to be combined with `page: evidence.pageId`. */
export function revisionReachabilityClause(evidence: Readonly<PageVersionEvidence>): Record<string, unknown> {
  return revisionReachabilityClauseFor(evidence.pageId, canonicalPointers(evidence));
}

/**
 * The same rule over a row already in hand: it must name `pageId`, and be committed or a well-formed staged row
 * that is one of `canonical` — the pointers the reader took from that Page.
 */
export function isRevisionRowReachable(
  row: { _id: unknown; page?: unknown; authorizationStage?: unknown },
  pageId: Types.ObjectId,
  canonical: readonly Types.ObjectId[],
): boolean {
  if (!isObjectId(row.page) || !row.page.equals(pageId)) return false;
  const stage = revisionStageOf(row);
  if (stage.kind === 'absent') return true;
  if (stage.kind === 'corrupt' || !stage.stage.pageId.equals(pageId) || !isObjectId(row._id)) return false;
  const id = row._id;
  return canonical.some((pointer) => pointer.equals(id));
}

/**
 * R-B: whether a row read by a Page's own canonical pointer may be used for that Page. The row must not name another
 * Page; a row with no `page` at all is a legacy row written before Revisions named their Page, and the pointer
 * itself is its ownership. A staged row is used only when its stage is well formed and names this very Page.
 * Nothing here is a lookup by a caller-supplied id.
 */
export function isCanonicalPointerRow(row: { _id: unknown; page?: unknown; authorizationStage?: unknown }, pageId: Types.ObjectId): boolean {
  if (row.page !== undefined && row.page !== null && !(isObjectId(row.page) && row.page.equals(pageId))) return false;
  const stage = revisionStageOf(row);
  return stage.kind === 'absent' || (stage.kind === 'ok' && stage.stage.pageId.equals(pageId));
}

/** The owner of one Revision: its id, the Page it names, and whether it is staged. No body, no metadata. */
export type RevisionOwnerRef = Readonly<{ _id: Types.ObjectId; page: Types.ObjectId | null; staged: boolean }>;

export type RevisionOwnerRefResult = { kind: 'ok'; ref: RevisionOwnerRef } | { kind: 'not-found' };
export type RevisionOwnerRefsResult =
  | { kind: 'ok'; pageId: Types.ObjectId; refs: readonly RevisionOwnerRef[] }
  | { kind: 'not-found' }
  | { kind: 'mixed-owner' };

type OwnerRow = { _id: Types.ObjectId; page?: unknown; authorizationStage?: unknown };

const OWNER_PROJECTION = { _id: 1, page: 1, authorizationStage: 1 } as const;

const toOwnerRef = (row: OwnerRow): RevisionOwnerRef =>
  Object.freeze({ _id: row._id, page: isObjectId(row.page) ? row.page : null, staged: Object.hasOwn(row, 'authorizationStage') });

async function readOwnerRows(crowi: Crowi, ids: readonly Types.ObjectId[]): Promise<OwnerRow[]> {
  const Revision = crowi.model('Revision');
  return guarded('revision', () =>
    Revision.collection.find({ _id: { $in: [...ids] } }, { projection: OWNER_PROJECTION, readPreference: 'primary' }).toArray(),
  ) as Promise<OwnerRow[]>;
}

/** The owner of a caller-named Revision, read before anything is authorized. */
export async function findRevisionOwnerRef(crowi: Crowi, id: Types.ObjectId): Promise<RevisionOwnerRefResult> {
  requireRevisionReaderSnapshot(crowi);
  const [row] = await readOwnerRows(crowi, [id]);
  return row ? { kind: 'ok', ref: toOwnerRef(row) } : { kind: 'not-found' };
}

/** The common owner of a batch of caller-named Revisions: every id must exist and name one and the same Page. */
export async function findRevisionOwnerRefs(crowi: Crowi, ids: readonly Types.ObjectId[]): Promise<RevisionOwnerRefsResult> {
  requireRevisionReaderSnapshot(crowi);
  const unique: Types.ObjectId[] = [];
  const seen = new Set<string>();
  for (const id of ids) {
    if (seen.has(id.toHexString())) continue;
    seen.add(id.toHexString());
    unique.push(id);
  }
  const rows = await readOwnerRows(crowi, unique);
  const byId = new Map(rows.map((row) => [row._id.toHexString(), row]));
  const refs: RevisionOwnerRef[] = [];
  for (const id of unique) {
    const row = byId.get(id.toHexString());
    if (!row) return { kind: 'not-found' };
    refs.push(toOwnerRef(row));
  }
  const owner = refs[0]?.page ?? null;
  if (owner === null) return { kind: 'not-found' };
  if (refs.some((ref) => ref.page === null || !ref.page.equals(owner))) return { kind: 'mixed-owner' };
  return { kind: 'ok', pageId: owner, refs };
}

/**
 * A metadata-only reference to one reachable Revision of the evidence's Page — for a reader that needs to know a
 * Revision belongs to the Page and is visible (a comment's revision reference), not its body.
 */
export async function findReachableRevisionRef(
  crowi: Crowi,
  id: Types.ObjectId,
  pageId: Types.ObjectId,
  evidence: Readonly<PageVersionEvidence>,
): Promise<Readonly<{ _id: Types.ObjectId; page: Types.ObjectId }> | null> {
  requireRevisionReaderSnapshot(crowi);
  if (!pageId.equals(evidence.pageId)) return null;
  const Revision = crowi.model('Revision');
  const row = (await guarded('revision', () =>
    Revision.collection.findOne(
      { $and: [{ _id: id, page: evidence.pageId }, revisionReachabilityClause(evidence)] },
      { projection: { _id: 1, page: 1 }, readPreference: 'primary' },
    ),
  )) as { _id: Types.ObjectId; page: Types.ObjectId } | null;
  return row ? Object.freeze({ _id: row._id, page: row.page }) : null;
}

/** One reachable Revision of the evidence's Page, with its author populated; null when it is missing, foreign or unreachable. */
export async function findReachableRevision(crowi: Crowi, id: Types.ObjectId, evidence: Readonly<PageVersionEvidence>): Promise<RevisionDocument | null> {
  requireRevisionReaderSnapshot(crowi);
  const Revision = crowi.model('Revision');
  return guarded('revision', () =>
    Revision.findOne({ $and: [{ _id: id, page: evidence.pageId }, revisionReachabilityClause(evidence)] })
      .read('primary')
      .populate('author')
      .exec(),
  );
}

/**
 * Every requested Revision, or nothing: a batch with one id that is missing, foreign or unreachable answers null,
 * never the part that matched. Ids are deduplicated by first occurrence; the result is newest first.
 */
export async function findReachableRevisions(
  crowi: Crowi,
  ids: readonly Types.ObjectId[],
  evidence: Readonly<PageVersionEvidence>,
): Promise<RevisionDocument[] | null> {
  requireRevisionReaderSnapshot(crowi);
  const unique = [...new Map(ids.map((id) => [id.toHexString(), id])).values()];
  const Revision = crowi.model('Revision');
  const rows = await guarded('revision', () =>
    Revision.find({ $and: [{ _id: { $in: unique }, page: evidence.pageId }, revisionReachabilityClause(evidence)] })
      .read('primary')
      .sort({ createdAt: -1, _id: -1 })
      .populate('author')
      .exec(),
  );
  return rows.length === unique.length ? rows : null;
}

/** A Page-like row with its two content pointers, as a list reader holds it. */
type PointerBearingPage = { _id: Types.ObjectId; revision?: unknown };

/**
 * Populate `revision` on a list of Pages from each Page's own canonical pointer. One query reads the pointed-to
 * Revisions from the primary; a row is attached only when it is acceptable as that Page's pointer — it names no
 * other Page, and a staged one's stage names that Page. Anything else leaves the Page with the bare pointer id. `author` populates the attached rows'
 * authors; `lean` attaches plain objects (for a lean stream) instead of documents; `select` projects the attached rows (a list row passes
 * `PAGE_LIST_REVISION_SELECT`, which keeps the fields the pointer check reads).
 */
export async function populateCanonicalRevisions<T extends PointerBearingPage>(
  crowi: Crowi,
  pages: readonly T[],
  opts: { author?: boolean; lean?: boolean; select?: string } = {},
): Promise<T[]> {
  requireRevisionReaderSnapshot(crowi);
  const pointerOf = (page: PointerBearingPage): Types.ObjectId | null => {
    const value = page.revision as unknown;
    if (isObjectId(value)) return value;
    if (typeof value === 'object' && value !== null && isObjectId((value as { _id?: unknown })._id)) return (value as { _id: Types.ObjectId })._id;
    return null;
  };
  const ids = pages.map(pointerOf).filter((id): id is Types.ObjectId => id !== null);
  if (ids.length === 0) return [...pages];
  const Revision = crowi.model('Revision');
  const rows = await guarded('revision', () => {
    const query = Revision.find({ _id: { $in: ids } }).read('primary');
    if (opts.select) query.select(opts.select);
    return (opts.author ? query.populate({ path: 'author', model: 'User' }) : query).exec();
  });
  const byId = new Map(rows.map((row) => [row._id.toHexString(), row]));
  for (const page of pages) {
    const pointer = pointerOf(page);
    const row = pointer ? byId.get(pointer.toHexString()) : undefined;
    const raw = row?.toObject({ depopulate: true }) as OwnerRow | undefined;
    const reachable = raw !== undefined && pointer !== null && isCanonicalPointerRow(raw, page._id);
    (page as { revision?: unknown }).revision = reachable && row ? (opts.lean ? row.toObject() : row) : pointer;
  }
  return [...pages];
}
