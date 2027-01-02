import {
  BATCH_MOVE_REVERSE_MESSAGES,
  BATCH_MOVE_REVERSE_NOTICE,
  type BatchMoveEntry,
  type BatchMoveReverse,
  type BatchMoveReverseEntry,
  type BatchMoveReverseReason,
} from '@crowi/api-contract';
import { type QueryFilter, Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { readAuthorizationOperationPrimary } from 'src/models/authorization-operation';
import { type BatchMoveEntryDocument, type BatchMovePageDocument, readBatchMoveEntries, readBatchMovePages } from 'src/models/batch-move';
import type { PageDocument } from 'src/models/page';
import { isLowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { type PolicySnapshotHead, readCurrentPolicies } from 'src/models/page-access-policy';
import { STATUS_DELETED } from 'src/models/page-visibility';
import type { UserDocument } from 'src/models/user';
import { assertCurrentModelReadViewer, type PageViewer, readViewer } from '../page-authorization-read';
import { isWithinSegment, segmentBase, segmentRegex } from './anchor-resolver';
import { BATCH_MOVE_COMMAND } from './batch-move-operations';
import { MAX_BATCH_ENTRIES } from './batch-move-planner';
import { mapMovedPath } from './move-preview';

/**
 * The mapping table that moves a finished batch back. It proposes moves from what the caller can read now; whether they
 * are allowed is decided only by the ordinary preview and execute. Nothing here writes.
 */

/** Newly created Pages read per folder to describe it, one past what a description counts. */
const COMES_ALONG_LIMIT = 501;

export type BatchMoveReverseOutcome = { kind: 'ok'; reverse: BatchMoveReverse } | { kind: 'not-found' } | { kind: 'not-finished' };

type NotReturnedReason = BatchMoveReverseEntry['notReturned'][number]['reason'];

interface ReadPage {
  _id: Types.ObjectId;
  path: string;
  status?: string | null;
  createdAt?: Date | null;
  effectiveAccessPolicyId?: Types.ObjectId | null;
}

/** A mover the caller can read, with the row that says where it was. */
interface Mover {
  row: BatchMovePageDocument;
  page: ReadPage;
}

/** One row of the table: where its source sits now, where it goes, and the move it sends. */
export interface ReverseRow {
  entryIndex: number;
  from: string;
  to: string;
  folder: boolean;
  move: BatchMoveEntry;
}

interface EntryPlan {
  entry: BatchMoveEntryDocument;
  form: BatchMoveReverseEntry['form'];
  reason: BatchMoveReverseReason | null;
  rows: PlannedRow[];
  comesAlong: BatchMoveReverseEntry['comesAlong'];
  renamedInside: BatchMoveReverseEntry['renamedInside'];
  notReturned: BatchMoveReverseEntry['notReturned'];
}

/** A row with what the caller can see it move: the readable Pages it counts, and those of them the batch moved. */
interface PlannedRow extends ReverseRow {
  pageCount: number;
  movers: readonly Mover[];
}

/** Candidates of a `pages` entry before the access-area rule. */
interface Pending {
  plan: EntryPlan;
  candidates: Mover[];
}

const byPath = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const notReturnedOf = (mover: Mover, reason: NotReturnedReason) => ({ path: mover.page.path, originalPath: mover.row.fromPath, reason });

const pageFilter = (viewer: PageViewer, conditions: Record<string, unknown>) => ({ $and: [viewer.readFilter, conditions] }) as QueryFilter<PageDocument>;

async function findReadable(crowi: Crowi, viewer: PageViewer, conditions: Record<string, unknown>, limit?: number): Promise<ReadPage[]> {
  const query = crowi
    .model('Page')
    .find(pageFilter(viewer, conditions))
    .select('path status createdAt effectiveAccessPolicyId')
    .sort({ _id: 1 })
    .read('primary');
  if (limit !== undefined) query.limit(limit);
  return (await query.lean().exec()) as unknown as ReadPage[];
}

/** The real, not trashed Pages under `root`: the region a subtree move takes. */
const regionOf = (root: string): Record<string, unknown> => ({
  path: { $regex: segmentRegex(root) },
  redirectTo: null,
  status: { $ne: STATUS_DELETED },
});

/** Where a Page under the entry's destination lands when the entry is moved back. */
const returnsTo = (path: string, entry: BatchMoveEntryDocument): string =>
  mapMovedPath(path, { rootFrom: entry.toPath, rootTo: entry.fromPath, fromBase: segmentBase(entry.toPath), toBase: segmentBase(entry.fromPath) });

const moveOf = (source: { page_id: string } | { from_path: string }, toPath: string, includeDescendants: boolean): BatchMoveEntry => ({
  ...source,
  to_path: toPath,
  include_descendants: includeDescendants,
  create_redirect: false,
});

/** Whether `a` needs the path `b` is using now, so that `b` has to move first. */
function needs(a: ReverseRow, b: ReverseRow): boolean {
  return a.to === b.from || (b.folder && isWithinSegment(a.to, b.from)) || (a.folder && isWithinSegment(b.from, a.to));
}

/** Strongly connected components of the `needs` graph, as sorted row positions. */
function groupsOf(edges: readonly (readonly number[])[]): number[][] {
  const index = new Array<number>(edges.length).fill(-1);
  const low = new Array<number>(edges.length).fill(0);
  const onStack = new Array<boolean>(edges.length).fill(false);
  const stack: number[] = [];
  const groups: number[][] = [];
  let next = 0;
  const visit = (v: number): void => {
    index[v] = low[v] = next++;
    stack.push(v);
    onStack[v] = true;
    for (const w of edges[v]) {
      if (index[w] === -1) {
        visit(w);
        low[v] = Math.min(low[v], low[w]);
      } else if (onStack[w]) low[v] = Math.min(low[v], index[w]);
    }
    if (low[v] !== index[v]) return;
    const group: number[] = [];
    let w: number;
    do {
      w = stack.pop() as number;
      onStack[w] = false;
      group.push(w);
    } while (w !== v);
    groups.push(group.sort((a, b) => a - b));
  };
  for (let v = 0; v < edges.length; v++) if (index[v] === -1) visit(v);
  return groups;
}

/**
 * The first rows of a table that can run on their own. `rows` are in the order of the entries, then of paths. Within the
 * limit all of them are taken as they are; past it, a row goes after whatever uses the path it needs, rows that use each
 * other's paths stay together, and the cut falls between such groups. A group larger than the limit fits no batch: it,
 * and every row that needs it to move first, is returned as `unfit`.
 */
export function takeReverseTable<T extends ReverseRow>(rows: readonly T[], limit: number): { table: T[]; remaining: number; unfit: T[] } {
  if (rows.length <= limit) return { table: [...rows], remaining: 0, unfit: [] };

  const edges = rows.map((a, i) => rows.flatMap((b, j) => (i !== j && needs(a, b) ? [j] : [])));
  const groups = groupsOf(edges);
  const groupOf = new Array<number>(rows.length);
  groups.forEach((members, group) => {
    for (const member of members) groupOf[member] = group;
  });
  /** The groups each group has to wait for, and the groups waiting for it. */
  const requires = groups.map(
    (members, group) => new Set(members.flatMap((member) => edges[member].map((other) => groupOf[other]).filter((g) => g !== group))),
  );
  const waiting = requires.map((set) => set.size);
  const dependents = groups.map((): number[] => []);
  requires.forEach((set, group) => {
    for (const required of set) dependents[required].push(group);
  });

  const table: T[] = [];
  const unfit: T[] = [];
  const blocked = new Set<number>();
  const ready = groups.flatMap((_, group) => (waiting[group] === 0 ? [group] : []));
  let full = false;
  let remaining = 0;
  while (ready.length > 0) {
    ready.sort((a, b) => groups[a][0] - groups[b][0]);
    const group = ready.shift() as number;
    const members = groups[group].map((member) => rows[member]);
    if (members.length > limit || [...requires[group]].some((required) => blocked.has(required))) {
      blocked.add(group);
      unfit.push(...members);
    } else if (!full && table.length + members.length <= limit) {
      table.push(...members);
    } else {
      full = true;
      remaining += members.length;
    }
    for (const dependent of dependents[group]) {
      waiting[dependent] -= 1;
      if (waiting[dependent] === 0) ready.push(dependent);
    }
  }
  return { table, remaining, unfit };
}

interface Classified {
  candidates: Mover[];
  renamed: Mover[];
  notReturned: BatchMoveReverseEntry['notReturned'];
}

function classify(entry: BatchMoveEntryDocument, movers: readonly Mover[], folder: boolean): Classified {
  const out: Classified = { candidates: [], renamed: [], notReturned: [] };
  const skip = (mover: Mover, reason: NotReturnedReason) => out.notReturned.push(notReturnedOf(mover, reason));
  for (const mover of movers) {
    const { path, status } = mover.page;
    if (status === STATUS_DELETED) skip(mover, 'TRASHED');
    else if (path === mover.row.fromPath) skip(mover, 'ALREADY_BACK');
    else if (path === mover.row.toPath && isWithinSegment(mover.row.fromPath, mover.row.toPath)) skip(mover, 'RETURNS_BELOW_ITSELF');
    else if (path === mover.row.toPath) out.candidates.push(mover);
    else if (folder && isWithinSegment(path, entry.toPath)) out.renamed.push(mover);
    else skip(mover, 'MOVED_AWAY');
  }
  return out;
}

/** Whether a real Page no one can tell apart from the batch's own sits in the folder: existence only, read without the read filter. */
async function hasUnrelatedPage(
  crowi: Crowi,
  input: { root: string; own: readonly Types.ObjectId[]; others: readonly Types.ObjectId[]; batchCreatedAt: Date },
): Promise<boolean> {
  const found = await crowi.model('Page').collection.findOne(
    {
      ...regionOf(input.root),
      _id: { $nin: [...input.own] },
      $or: [{ _id: { $in: [...input.others] } }, { createdAt: { $not: { $gt: input.batchCreatedAt } } }],
    },
    { projection: { _id: 1 }, readPreference: 'primary' },
  );
  return found !== null;
}

/**
 * Split the `pages` candidates into those one row can move and those under an access area of their own: moving the top
 * of an area and its pages as separate rows changes where their access comes from, and the planner refuses the batch.
 */
async function splitByAccessArea(crowi: Crowi, viewer: PageViewer, pending: readonly Pending[]): Promise<Set<Mover>> {
  const all = pending.flatMap((item) => item.candidates);
  const policyIds = [
    ...new Map(
      all.flatMap((m) => (m.page.effectiveAccessPolicyId ? [[objectIdHex(m.page.effectiveAccessPolicyId), m.page.effectiveAccessPolicyId] as const] : [])),
    ).values(),
  ];
  const heads = new Map((await readCurrentPolicies(crowi, policyIds)).map((head) => [objectIdHex(head._id), head]));
  const anchorIds = [...new Set([...heads.values()].flatMap((head) => (head.anchorPageId ? [objectIdHex(head.anchorPageId)] : [])))].map(
    (id) => new Types.ObjectId(id),
  );
  const anchors = new Map(
    (anchorIds.length === 0 ? [] : await findReadable(crowi, viewer, { _id: { $in: anchorIds }, redirectTo: null, status: { $ne: STATUS_DELETED } })).map(
      (anchor) => [objectIdHex(anchor._id), anchor],
    ),
  );

  const alone = new Map<string, boolean>();
  /** Whether no other real Page under the anchor uses its policy now, hidden and newer ones included. */
  const isAlone = async (anchor: ReadPage, head: PolicySnapshotHead): Promise<boolean> => {
    const key = objectIdHex(anchor._id);
    let result = alone.get(key);
    if (result === undefined) {
      const other = await crowi
        .model('Page')
        .collection.findOne(
          { ...regionOf(anchor.path), effectiveAccessPolicyId: head._id, _id: { $ne: anchor._id } },
          { projection: { _id: 1 }, readPreference: 'primary' },
        );
      result = other === null;
      alone.set(key, result);
    }
    return result;
  };

  const excluded = new Set<Mover>();
  for (const { plan, candidates } of pending) {
    for (const mover of candidates) {
      const pointer = mover.page.effectiveAccessPolicyId;
      const head = pointer ? heads.get(objectIdHex(pointer)) : undefined;
      if (head && head.anchorPageId === null) continue;
      const anchor = head?.anchorPageId ? anchors.get(objectIdHex(head.anchorPageId)) : undefined;
      const usable = head && anchor?.effectiveAccessPolicyId && objectIdHex(anchor.effectiveAccessPolicyId) === objectIdHex(head._id);
      if (usable && !isWithinSegment(anchor.path, plan.entry.toPath)) continue;
      if (usable && objectIdHex(anchor._id) === objectIdHex(mover.page._id) && (await isAlone(anchor, head))) continue;
      excluded.add(mover);
    }
  }
  return excluded;
}

export async function buildBatchMoveReverse(crowi: Crowi, input: { operationId: string; actor: UserDocument }): Promise<BatchMoveReverseOutcome> {
  if (!isLowercaseObjectIdHex(input.operationId)) return { kind: 'not-found' };
  const operation = await readAuthorizationOperationPrimary(crowi, new Types.ObjectId(input.operationId));
  if (!operation || operation.kind !== 'page-transition' || operation.command !== BATCH_MOVE_COMMAND || operation.actorKey !== objectIdHex(input.actor._id)) {
    return { kind: 'not-found' };
  }
  if (operation.state === 'pending') return { kind: 'not-finished' };

  const entries = await readBatchMoveEntries(crowi, operation._id);
  const moverRows = (await readBatchMovePages(crowi, operation._id)).filter((row) => row.role === 'mover');
  const viewer = await readViewer(crowi, input.actor._id, 'read', { lifecycle: 'any' });

  const moverIds = moverRows.map((row) => row.pageId);
  const readable = new Map(
    (moverIds.length === 0 ? [] : await findReadable(crowi, viewer, { _id: { $in: moverIds } })).map((page) => [objectIdHex(page._id), page]),
  );

  const plans: EntryPlan[] = [];
  const pending: Pending[] = [];
  for (const entry of entries) {
    const rows = moverRows.filter((row) => row.entryIndex === entry.index);
    const topRow = rows.find((row) => row.fromPath === entry.fromPath && row.toPath === entry.toPath);
    const folder = entry.includeDescendants || !topRow;
    const movers = rows
      .flatMap((row) => {
        const page = readable.get(objectIdHex(row.pageId));
        return page ? [{ row, page }] : [];
      })
      .sort((a, b) => byPath(a.page.path, b.page.path));
    const { candidates, renamed, notReturned } = classify(entry, movers, folder);
    const plan: EntryPlan = { entry, form: 'left-out', reason: 'NOTHING_TO_RETURN', rows: [], comesAlong: [], renamedInside: [], notReturned };
    plans.push(plan);

    const asPages = (reason: BatchMoveReverseReason | null) => {
      plan.reason = reason;
      // A page renamed inside the folder is not where the batch put it, so one-by-one it is not returned.
      for (const mover of renamed) plan.notReturned.push(notReturnedOf(mover, 'MOVED_AWAY'));
      pending.push({ plan, candidates });
    };
    if (candidates.length === 0 && renamed.length === 0) continue;
    if (!folder) {
      asPages(null);
      continue;
    }
    if (isWithinSegment(entry.fromPath, entry.toPath)) {
      asPages('RETURNS_BELOW_ITSELF');
      continue;
    }
    const topCandidate = topRow ? candidates.find((mover) => mover.row === topRow) : undefined;
    if (topRow && !topCandidate) {
      asPages('TOP_PAGE_NOT_THERE');
      continue;
    }
    const own = rows.map((row) => row.pageId);
    const others = moverRows.filter((row) => row.entryIndex !== entry.index).map((row) => row.pageId);
    if (await hasUnrelatedPage(crowi, { root: entry.toPath, own, others, batchCreatedAt: operation.createdAt })) {
      asPages('OTHER_PAGES_INSIDE');
      continue;
    }

    const created = await findReadable(
      crowi,
      viewer,
      { ...regionOf(entry.toPath), _id: { $nin: moverIds }, createdAt: { $gt: operation.createdAt } },
      COMES_ALONG_LIMIT,
    );
    plan.form = 'folder';
    plan.reason = null;
    plan.comesAlong = created.map((page) => ({ path: page.path, returnsTo: returnsTo(page.path, entry) })).sort((a, b) => byPath(a.path, b.path));
    plan.renamedInside = renamed.map((mover) => ({
      path: mover.page.path,
      originalPath: mover.row.fromPath,
      returnsTo: returnsTo(mover.page.path, entry),
    }));
    const source = topCandidate ? { page_id: objectIdHex(topCandidate.page._id) } : { from_path: entry.toPath };
    // A folder with no Page of its own goes back to the folder base, as the planner reads a rootless source.
    const to = topCandidate ? entry.fromPath : segmentBase(entry.fromPath) || entry.fromPath;
    const inside = [...candidates, ...renamed];
    plan.rows = [
      {
        entryIndex: entry.index,
        from: entry.toPath,
        to,
        folder: true,
        move: moveOf(source, to, true),
        pageCount: inside.length + created.length,
        movers: inside,
      },
    ];
  }

  const excluded = pending.length > 0 ? await splitByAccessArea(crowi, viewer, pending) : new Set<Mover>();
  for (const { plan, candidates } of pending) {
    const movable = candidates.filter((mover) => !excluded.has(mover));
    for (const mover of candidates) {
      if (excluded.has(mover)) plan.notReturned.push(notReturnedOf(mover, 'OWN_ACCESS_AREA'));
    }
    if (movable.length === 0) {
      plan.reason = 'NOTHING_TO_RETURN';
      continue;
    }
    plan.form = 'pages';
    plan.rows = movable.map((mover) => ({
      entryIndex: plan.entry.index,
      from: mover.page.path,
      to: mover.row.fromPath,
      folder: false,
      move: moveOf({ page_id: objectIdHex(mover.page._id) }, mover.row.fromPath, false),
      pageCount: 1,
      movers: [mover],
    }));
  }

  // Every read is done: a snapshot that moved since the filter was built discards the whole answer.
  await assertCurrentModelReadViewer(crowi, viewer);

  const { table, unfit } = takeReverseTable(
    plans.flatMap((plan) => plan.rows),
    MAX_BATCH_ENTRIES,
  );
  const positions = new Map(table.map((row, position) => [row.move, position]));
  const tooLarge = new Set(unfit.map((row) => row.move));

  const reverseEntries: BatchMoveReverseEntry[] = plans.map((plan) => {
    const taken = plan.rows.filter((row) => positions.has(row.move));
    for (const row of plan.rows.filter((r) => tooLarge.has(r.move))) {
      for (const mover of row.movers) plan.notReturned.push(notReturnedOf(mover, 'TOO_MANY_TO_SWAP'));
    }
    if (plan.rows.length > 0 && plan.rows.every((row) => tooLarge.has(row.move))) {
      Object.assign(plan, { form: 'left-out', reason: 'NOTHING_TO_RETURN', comesAlong: [], renamedInside: [] });
    }
    return {
      index: plan.entry.index,
      fromPath: plan.entry.fromPath,
      toPath: plan.entry.toPath,
      form: plan.form,
      reason: plan.reason,
      message: plan.reason ? BATCH_MOVE_REVERSE_MESSAGES[plan.reason] : null,
      moveIndexes: taken.map((row) => positions.get(row.move) as number).sort((a, b) => a - b),
      remaining: plan.rows.filter((row) => !positions.has(row.move) && !tooLarge.has(row.move)).length,
      pageCount: taken.reduce((sum, row) => sum + row.pageCount, 0),
      comesAlong: plan.comesAlong,
      renamedInside: plan.renamedInside,
      notReturned: plan.notReturned,
    };
  });

  return {
    kind: 'ok',
    reverse: {
      operationId: input.operationId,
      notice: BATCH_MOVE_REVERSE_NOTICE,
      state: operation.state as BatchMoveReverse['state'],
      moves: table.map((row) => row.move),
      remaining: reverseEntries.reduce((sum, entry) => sum + entry.remaining, 0),
      entries: reverseEntries,
    },
  };
}
