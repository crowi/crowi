import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  BATCH_MOVE_CONFLICT_MESSAGES,
  BATCH_MOVE_HIDDEN_PAGES_NOTICE,
  type BatchMoveConflict,
  type BatchMoveConflictCode,
  type BatchMoveEntry,
  type BatchMovePreview,
} from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { nullOrValue } from 'src/models/access-components';
import { canonicalJson } from 'src/models/authorization-model-support';
import type { BatchMovePageExpected } from 'src/models/batch-move';
import { objectIdHex } from 'src/models/page-access-canonical';
import { type PolicySnapshotHead, readCurrentPolicy } from 'src/models/page-access-policy';
import { isTransitionalPageStatus } from 'src/models/page-visibility';
import type { UserDocument } from 'src/models/user';
import { resolveSignedTokenSecret } from 'src/util/signed-token-factory';
import { snapshotOfEvidence } from '../page-authorization';
import { type PageVersionEvidence, readRequestAuthority } from '../page-authorization-evaluator';
import { authorizePagesRead } from '../page-authorization-read';
import { authorizeStructuralPolicy, isWithinSegment, segmentBase } from './anchor-resolver';
import {
  authorizeRoot,
  buildMovePlan,
  type HierarchyRefusal,
  hexOrNull,
  isHierarchyBusy,
  type MovePlan,
  mapMovedPath,
  readEvidence,
  scanAllMembers,
} from './move-preview';

/**
 * The plan of a batch move: many single moves expanded against one tree, accepted only when none of them changes who
 * can read or edit any Page. The preview and every re-plan of an execute go through `planBatchMove`, so both decide
 * the same way. Nothing here writes.
 */

/** Below MAX_BATCH_PAGES because each entry is planned on its own: 500 entries took minutes to preview, longer than a proxy waits. */
export const MAX_BATCH_ENTRIES = 100;
/** Pages that move; the redirect stubs a batch replaces are not counted. */
export const MAX_BATCH_PAGES = 500;

const TOKEN_DOMAIN = 'crowi-batch-move-preview-v1';
const TOKEN_PREFIX = 'v1.';
const PAGE_ID = /^[0-9a-f]{24}$/i;
const PATH_BATCH = 500;

export interface BatchMovePlanRequest {
  actor: UserDocument;
  moves: readonly BatchMoveEntry[];
  /** Called once per entry of each pass; `false` stops the planning (a caller that lost its lease). */
  onEntry?: () => Promise<boolean>;
}

export interface BatchPlanEntry {
  index: number;
  sourcePageId: Types.ObjectId | null;
  /** The source as the batch resolved it: the root Page's path, or the folder base; null when unresolved. */
  fromPath: string | null;
  /** The root's destination (the folder base for a folder). */
  toPath: string;
  includeDescendants: boolean;
  createRedirect: boolean;
  /** Every Page the entry moves, hidden ones included. */
  pageCount: number;
  visiblePageCount: number;
  /** The stub paths left by the Pages the caller can read. */
  redirectPaths: string[];
}

export interface BatchPlanMover {
  pageId: Types.ObjectId;
  entryIndex: number;
  subtree: boolean;
  fromPath: string;
  toPath: string;
  createsStub: boolean;
  /** Whether the caller can read the Page: only such Pages are counted or named back to them. */
  visible: boolean;
  expected: BatchMovePageExpected;
}

/** A redirect stub a Page moving onto its path replaces. */
export interface BatchPlanStub {
  pageId: Types.ObjectId;
  entryIndex: number;
  path: string;
  expected: BatchMovePageExpected;
  policyHeadRevision: string | null;
}

export interface BatchMovePlan {
  entries: BatchPlanEntry[];
  movers: BatchPlanMover[];
  stubs: BatchPlanStub[];
  conflicts: BatchMoveConflict[];
  previewToken: string | null;
}

export type BatchPlanRefusal =
  | { status: 400; code: 'BATCH_MOVE_ENTRY_INVALID' | 'BATCH_MOVE_TOO_LARGE' }
  | { status: 409; code: 'POLICY_MODEL_REQUIRED' | 'PAGE_TRANSITION_IN_PROGRESS' }
  | { status: 'stopped' };

export type BatchPlanResult = { ok: true; plan: BatchMovePlan } | { ok: false; refusal: BatchPlanRefusal };

const refuse = (refusal: BatchPlanRefusal): BatchPlanResult => ({ ok: false, refusal });

/** An entry as the token binds it and the planner reads it. */
interface NormalizedEntry {
  index: number;
  pageId: string | null;
  fromPath: string | null;
  toPath: string;
  includeDescendants: boolean;
  createRedirect: boolean;
  input: BatchMoveEntry;
}

/** A resolved entry the caller is allowed to move. */
interface Source {
  entry: NormalizedEntry;
  root: PageVersionEvidence | null;
  rootFrom: string;
  rootTo: string;
  fromBase: string;
  toBase: string;
  includeDescendants: boolean;
  movers: PageVersionEvidence[];
}

type PermissionCode = 'BATCH_MOVE_PAGE_NOT_FOUND' | 'BATCH_MOVE_NOT_PERMITTED' | 'BATCH_MOVE_POLICY_UNUSABLE';
type SourceResult = { kind: 'ok'; source: Source; held: boolean } | { kind: 'refused'; code: PermissionCode };

const toPageId = (id: string): Types.ObjectId => new Types.ObjectId(id);
const uniqueSorted = (values: readonly number[]): number[] => [...new Set(values)].sort((a, b) => a - b);

function expectedOf(evidence: PageVersionEvidence): BatchMovePageExpected {
  const generation = evidence.raw.accessGeneration;
  return {
    path: evidence.path,
    generation: generation.present && typeof generation.value === 'number' ? generation.value : 0,
    revision: evidence.revision,
    currentRevision: evidence.currentRevision,
    collabLifecycleVersion: evidence.collabLifecycleVersion,
    pointer: evidence.effectiveAccessPolicyId,
    status: nullOrValue(evidence.raw.status),
    redirectTo: evidence.redirectTo,
  };
}

type HeadCache = Map<string, PolicySnapshotHead | null>;

async function headOf(crowi: Crowi, cache: HeadCache, pointer: Types.ObjectId): Promise<PolicySnapshotHead | null> {
  const hex = objectIdHex(pointer);
  let head = cache.get(hex);
  if (head === undefined) {
    head = await readCurrentPolicy(crowi, pointer);
    cache.set(hex, head);
  }
  return head;
}

/**
 * Resolve one entry's source, expand it (reading no further than one Page past the limit) and check the
 * permissions a single move checks. A hidden or absent source is not found before anything about it is told.
 */
async function resolveSource(crowi: Crowi, actorId: Types.ObjectId, entry: NormalizedEntry, heads: HeadCache): Promise<SourceResult> {
  const notFound: SourceResult = { kind: 'refused', code: 'BATCH_MOVE_PAGE_NOT_FOUND' };
  let rootId = entry.pageId ? toPageId(entry.pageId) : null;
  if (!rootId) {
    const found = await crowi
      .model('Page')
      .collection.findOne({ path: entry.fromPath, redirectTo: null }, { projection: { _id: 1 }, readPreference: 'primary' });
    rootId = found ? (found._id as unknown as Types.ObjectId) : null;
  }

  let root: PageVersionEvidence | null = null;
  let held = false;
  let rootFrom: string;
  let rootTo: string;
  let includeDescendants = entry.includeDescendants;
  if (rootId) {
    const evidence = await readEvidence(crowi, rootId);
    if (!evidence || evidence === 'malformed' || evidence.redirectTo !== null || evidence.accessPolicyTransition) return notFound;
    const denied = await authorizeRoot(crowi, evidence, actorId, 'model');
    if (denied) return denied.status === 403 ? { kind: 'refused', code: 'BATCH_MOVE_NOT_PERMITTED' } : notFound;
    held = Boolean(evidence.historyTransition) || isTransitionalPageStatus(nullOrValue(evidence.raw.status));
    root = evidence;
    rootFrom = evidence.path;
    rootTo = entry.toPath;
  } else {
    includeDescendants = true;
    rootFrom = segmentBase(entry.fromPath as string);
    rootTo = segmentBase(entry.toPath);
  }

  const movers: PageVersionEvidence[] = root ? [root] : [];
  if (includeDescendants) {
    for (const id of await scanAllMembers(crowi, rootFrom, { truncate: true })) {
      if (movers.length > MAX_BATCH_PAGES) break;
      if (root && id.equals(root.pageId)) continue;
      const evidence = await readEvidence(crowi, id);
      if (!evidence || evidence === 'malformed' || evidence.redirectTo !== null) continue;
      movers.push(evidence);
    }
  }
  if (!root) {
    const decisions = await authorizePagesRead(
      crowi,
      movers.map((mover) => snapshotOfEvidence(mover)),
      actorId,
      'read',
      { lifecycle: 'any' },
    );
    if (![...decisions.values()].includes('allow')) return notFound;
  }

  const policies = new Map<string, PolicySnapshotHead>();
  for (const mover of movers) {
    if (mover.accessPolicyTransition || mover.historyTransition) {
      held = true;
      continue;
    }
    if (!mover.effectiveAccessPolicyId) return { kind: 'refused', code: 'BATCH_MOVE_POLICY_UNUSABLE' };
    const head = await headOf(crowi, heads, mover.effectiveAccessPolicyId);
    if (!head) return { kind: 'refused', code: 'BATCH_MOVE_POLICY_UNUSABLE' };
    policies.set(objectIdHex(head._id), head);
  }
  const decided = await authorizeStructuralPolicy(crowi, { actorId, targets: [...policies.values()].map((policy) => ({ policy })) });
  if (decided.kind === 'unavailable') return { kind: 'refused', code: 'BATCH_MOVE_POLICY_UNUSABLE' };
  if (decided.kind === 'deny') return { kind: 'refused', code: 'BATCH_MOVE_NOT_PERMITTED' };

  return {
    kind: 'ok',
    held,
    source: { entry, root, rootFrom, rootTo, fromBase: segmentBase(rootFrom), toBase: segmentBase(rootTo), includeDescendants, movers },
  };
}

/**
 * The move stays in one scope, changes no pointer but its movers' paths, and every redirect
 * stub it replaces at its destination is governed by the same policy as the Page landing on it.
 */
export function preservesAccess(plan: MovePlan): boolean {
  if (plan.mode !== 'model' || !plan.sameScope) return false;
  if (!plan.pages.every((page) => page.class === 'mover')) return false;
  if (plan.rule.movedTarget !== null || plan.publish !== null || plan.allowedStrategies.length > 0 || Object.keys(plan.confirmation).length > 0) return false;
  const samePointer = (stubPointer: string | null, moverPointer: string | null | undefined) => stubPointer !== null && stubPointer === moverPointer;
  if (plan.occupant) {
    const root = plan.pages.find((page) => plan.rootPageId !== null && page.pageId.equals(plan.rootPageId));
    if (!samePointer(plan.occupant.pointer, root?.pointer)) return false;
  }
  return plan.replacedStubs.every((stub) => samePointer(stub.pointer, plan.pages.find((page) => page.toPath === stub.path)?.pointer));
}

/**
 * No Page lands at or below another entry's anchor, neither at its final path nor at the stub it
 * leaves behind (which keeps the mover's pointer). Each entry's own plan cannot see the other entries' anchors.
 */
export function anchorCoverConflicts(plans: readonly { index: number; plan: MovePlan }[]): [number, number][] {
  const anchors = plans.flatMap(({ index, plan }) =>
    plan.pages.filter((page) => page.class === 'mover' && page.anchor).map((page) => ({ index, pageId: objectIdHex(page.pageId), path: page.toPath })),
  );
  if (anchors.length === 0) return [];
  const pairs = new Map<string, [number, number]>();
  for (const { index, plan } of plans) {
    for (const page of plan.pages) {
      if (page.class !== 'mover') continue;
      const landings = [page.toPath, ...(plan.createRedirect && !page.toPath.endsWith('/') ? [page.path] : [])];
      for (const anchor of anchors) {
        if (anchor.index === index || anchor.pageId === objectIdHex(page.pageId)) continue;
        if (!landings.some((landing) => isWithinSegment(landing, anchor.path))) continue;
        const pair = uniqueSorted([anchor.index, index]) as [number, number];
        pairs.set(pair.join(':'), pair);
      }
    }
  }
  return [...pairs.values()];
}

/** The prefixes a batch holds: every entry's source and destination root, without those inside another one. */
export function batchPrefixesOf(entries: readonly { fromPath: string | null; toPath: string }[]): string[] {
  const roots = [
    ...new Set(entries.flatMap((entry) => [entry.fromPath, entry.toPath]).flatMap((path) => (path === null ? [] : [segmentBase(path) || '/']))),
  ].sort((a, b) => a.length - b.length || (a < b ? -1 : 1));
  const out: string[] = [];
  for (const root of roots) {
    if (!out.some((prefix) => isWithinSegment(root, prefix))) out.push(root);
  }
  return out;
}

/** The busy check of a preview and of an execute before it is accepted; never part of the plan itself. */
export async function assertBatchMoveNotBusy(crowi: Crowi, plan: Pick<BatchMovePlan, 'entries'>): Promise<HierarchyRefusal | null> {
  return (await isHierarchyBusy(crowi, batchPrefixesOf(plan.entries))) ? { status: 409, code: 'AUTHORIZATION_OPERATION_IN_PROGRESS' } : null;
}

/** `v1.<base64url HMAC>` over the request and everything its plan rests on. No payload, no expiry, nothing stored. */
export function batchPreviewTokenOf(input: {
  actorId: Types.ObjectId;
  entries: readonly Omit<NormalizedEntry, 'index' | 'input'>[];
  planTokens: readonly (string | null)[];
  movers: readonly BatchPlanMover[];
  stubs: readonly BatchPlanStub[];
}): string {
  const byId = <T extends { id: string }>(rows: T[]): T[] => rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const payload = canonicalJson({
    domain: TOKEN_DOMAIN,
    actor: objectIdHex(input.actorId),
    entries: input.entries.map((entry) => ({
      pageId: entry.pageId,
      fromPath: entry.fromPath,
      toPath: entry.toPath,
      includeDescendants: entry.includeDescendants,
      createRedirect: entry.createRedirect,
    })),
    plans: input.planTokens,
    movers: byId(
      input.movers.map((mover) => ({
        id: objectIdHex(mover.pageId),
        fromPath: mover.fromPath,
        toPath: mover.toPath,
        currentRevision: hexOrNull(mover.expected.currentRevision),
        collabLifecycleVersion: mover.expected.collabLifecycleVersion,
      })),
    ),
    stubs: byId(
      input.stubs.map((stub) => ({
        id: objectIdHex(stub.pageId),
        path: stub.path,
        redirectTo: stub.expected.redirectTo,
        generation: stub.expected.generation,
        pointer: hexOrNull(stub.expected.pointer),
        headRevision: stub.policyHeadRevision,
      })),
    ),
  });
  return `${TOKEN_PREFIX}${createHmac('sha256', resolveSignedTokenSecret()).update(payload).digest('base64url')}`;
}

/** Constant-time comparison of a sent token with the one the current plan produces. */
export function verifyBatchPreviewToken(plan: Pick<BatchMovePlan, 'previewToken'>, token: string | undefined | null): boolean {
  if (!plan.previewToken || typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX)) return false;
  const a = Buffer.from(plan.previewToken);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

/** Collects conflicts once per code and entry set. */
function conflictCollector() {
  const conflicts = new Map<string, BatchMoveConflict>();
  return {
    add(code: BatchMoveConflictCode, entryIndexes: readonly number[], path: string | null): void {
      const indexes = uniqueSorted(entryIndexes);
      const key = `${code}:${indexes.join(',')}`;
      if (!conflicts.has(key)) conflicts.set(key, { code, entryIndexes: indexes, path, message: BATCH_MOVE_CONFLICT_MESSAGES[code] });
    },
    list: (): BatchMoveConflict[] => [...conflicts.values()],
  };
}

type Collector = ReturnType<typeof conflictCollector>;

interface PathRow {
  source: Source;
  pageHex: string;
  from: string;
  to: string;
  createsStub: boolean;
}

/** The same source named twice, and different names that cover some of the same Pages. */
function checkSources(sources: readonly Source[], conflicts: Collector): void {
  const identityOf = (source: Source) => (source.root ? `page:${objectIdHex(source.root.pageId)}` : `folder:${source.fromBase}`);
  const byIdentity = new Map<string, Source[]>();
  const owners = new Map<string, Source>();
  for (const source of sources) {
    const identity = identityOf(source);
    byIdentity.set(identity, [...(byIdentity.get(identity) ?? []), source]);
    for (const mover of source.movers) {
      const hex = objectIdHex(mover.pageId);
      const owner = owners.get(hex);
      if (!owner) owners.set(hex, source);
      else if (identityOf(owner) !== identity) {
        conflicts.add(
          'BATCH_MOVE_OVERLAPPING_RULE',
          [owner.entry.index, source.entry.index],
          owner.entry.input.from_path ?? source.entry.input.from_path ?? null,
        );
      }
    }
  }
  for (const group of byIdentity.values()) {
    if (group.length < 2) continue;
    conflicts.add(
      'BATCH_MOVE_DUPLICATE_SOURCE',
      group.map((source) => source.entry.index),
      group[0].entry.input.from_path ?? null,
    );
  }
}

/** The conflicts the paths alone decide. */
function checkPaths(crowi: Crowi, sources: readonly Source[], rows: readonly PathRow[], conflicts: Collector): void {
  const Page = crowi.model('Page') as ReturnType<Crowi['model']> & { isCreatableName(path: string): boolean; isRenamableName(path: string): boolean };
  const indexesOf = (group: readonly PathRow[]) => group.map((row) => row.source.entry.index);
  const groupBy = (keyOf: (row: PathRow) => string): Map<string, PathRow[]> => {
    const groups = new Map<string, PathRow[]>();
    for (const row of rows) {
      const key = keyOf(row);
      const group = groups.get(key);
      if (group) group.push(row);
      else groups.set(key, [row]);
    }
    return groups;
  };
  const distinctPages = (group: readonly PathRow[]) => new Set(group.map((row) => row.pageHex)).size > 1;

  for (const source of sources) {
    const { entry } = source;
    if (isWithinSegment(source.rootTo, source.rootFrom)) conflicts.add('BATCH_MOVE_DESTINATION_IN_SOURCE', [entry.index], entry.input.to_path);
    if (!source.root && (source.toBase === '' || !Page.isCreatableName(source.toBase)))
      conflicts.add('BATCH_MOVE_INVALID_NAME', [entry.index], entry.input.to_path);
  }
  for (const row of rows) {
    const { entry } = row.source;
    if (!Page.isRenamableName(row.from)) conflicts.add('BATCH_MOVE_INVALID_NAME', [entry.index], entry.input.from_path ?? null);
    else if (!Page.isCreatableName(row.to) || !Page.isRenamableName(row.to)) conflicts.add('BATCH_MOVE_INVALID_NAME', [entry.index], entry.input.to_path);
  }

  const byDestination = groupBy((row) => row.to);
  for (const group of byDestination.values()) {
    if (distinctPages(group)) conflicts.add('BATCH_MOVE_DUPLICATE_DESTINATION', indexesOf(group), group[0].source.entry.input.to_path);
  }
  for (const stub of rows.filter((row) => row.createsStub)) {
    for (const other of byDestination.get(stub.from) ?? []) {
      if (other.pageHex === stub.pageHex) continue;
      conflicts.add('BATCH_MOVE_REDIRECT_COLLISION', [stub.source.entry.index, other.source.entry.index], other.source.entry.input.to_path);
    }
  }
  for (const [base, group] of groupBy((row) => segmentBase(row.to))) {
    if (base !== '' && new Set(group.map((row) => row.to)).size > 1 && distinctPages(group)) {
      conflicts.add('BATCH_MOVE_DESTINATION_TWIN', indexesOf(group), group[0].source.entry.input.to_path);
    }
  }

  // A Page depends on the moving Page at its final path. Each Page depends on at most one, so a cycle is
  // found by following the chain once.
  const byPage = new Map<string, PathRow>();
  const byFrom = new Map<string, PathRow>();
  for (const row of rows) {
    if (!byPage.has(row.pageHex)) byPage.set(row.pageHex, row);
    if (!byFrom.has(row.from)) byFrom.set(row.from, row);
  }
  const settled = new Set<string>();
  for (const start of byPage.values()) {
    const chain: PathRow[] = [];
    const onChain = new Map<string, number>();
    let row: PathRow | undefined = start;
    while (row && !settled.has(row.pageHex)) {
      const seenAt = onChain.get(row.pageHex);
      if (seenAt !== undefined) {
        const cycle = chain.slice(seenAt);
        conflicts.add('BATCH_MOVE_CYCLE', indexesOf(cycle), cycle[0].source.entry.input.to_path);
        break;
      }
      onChain.set(row.pageHex, chain.length);
      chain.push(row);
      const next: PathRow | undefined = byFrom.get(row.to);
      row = next && next.pageHex !== row.pageHex ? next : undefined;
    }
    for (const visited of chain) settled.add(visited.pageHex);
  }
}

/** The refusal of one entry's own plan, as a conflict of that entry. */
function addRefusal(refusal: HierarchyRefusal, entry: NormalizedEntry, conflicts: Collector): void {
  const hidden = (code: PermissionCode) => conflicts.add(code, [entry.index], null);
  const named = (code: BatchMoveConflictCode) => conflicts.add(code, [entry.index], entry.input.to_path);
  if (refusal.status === 404) return hidden('BATCH_MOVE_PAGE_NOT_FOUND');
  if (refusal.status === 403) return hidden('BATCH_MOVE_NOT_PERMITTED');
  if (refusal.status === 409) return refusal.code === 'POLICY_UNUSABLE' ? hidden('BATCH_MOVE_POLICY_UNUSABLE') : named('BATCH_MOVE_ACCESS_CHANGE');
  const { code, conflicts: rows } = refusal.body.error;
  if (code === 'PAGE_INVALID_NAME') return named('BATCH_MOVE_INVALID_NAME');
  if (code === 'PAGE_EXISTS') return named('BATCH_MOVE_DESTINATION_OCCUPIED');
  // The twin check reads every entry, and only it knows whether the caller may be told of the twin.
  if (code === 'PAGE_TWIN_EXISTS') return;
  const reasons = new Set((rows ?? []).flatMap((row) => row.reasons));
  if (reasons.has('rename_tree.error.already_exists')) return named('BATCH_MOVE_DESTINATION_OCCUPIED');
  if (reasons.has('rename_tree.error.can_not_use_this_name') || reasons.has('PAGE_INVALID_NAME')) return named('BATCH_MOVE_INVALID_NAME');
  return named('BATCH_MOVE_ACCESS_CHANGE');
}

/** Real Pages that stay and differ from a final path only by the trailing slash. */
async function checkDestinationTwins(
  crowi: Crowi,
  input: {
    actorId: Types.ObjectId;
    entry: NormalizedEntry;
    landings: readonly string[];
    movingHex: ReadonlySet<string>;
    conflicts: Collector;
  },
): Promise<'found' | 'none'> {
  const twins = [...new Set(input.landings.filter((path) => segmentBase(path) !== '').map((path) => (path.endsWith('/') ? path.slice(0, -1) : `${path}/`)))];
  const staying: Types.ObjectId[] = [];
  for (let i = 0; i < twins.length; i += PATH_BATCH) {
    const rows = await crowi
      .model('Page')
      .collection.find({ path: { $in: twins.slice(i, i + PATH_BATCH) }, redirectTo: null }, { projection: { _id: 1 }, readPreference: 'primary' })
      .toArray();
    for (const row of rows) {
      const id = row._id as unknown as Types.ObjectId;
      if (!input.movingHex.has(objectIdHex(id))) staying.push(id);
    }
  }
  if (staying.length === 0) return 'none';
  const snapshots: ReturnType<typeof snapshotOfEvidence>[] = [];
  let unreadable = false;
  for (const id of staying) {
    const evidence = await readEvidence(crowi, id);
    if (evidence === 'malformed') unreadable = true;
    else if (evidence) snapshots.push(snapshotOfEvidence(evidence));
  }
  const decisions = await authorizePagesRead(crowi, snapshots, input.actorId, 'read', { lifecycle: 'any' });
  if (unreadable || [...decisions.values()].some((decision) => decision !== 'allow'))
    input.conflicts.add('BATCH_MOVE_PAGE_NOT_FOUND', [input.entry.index], null);
  else input.conflicts.add('BATCH_MOVE_DESTINATION_TWIN', [input.entry.index], input.entry.input.to_path);
  return 'found';
}

/** The shape of the request. */
function normalizeEntries(crowi: Crowi, moves: readonly BatchMoveEntry[]): NormalizedEntry[] | null {
  const Page = crowi.model('Page') as ReturnType<Crowi['model']> & { normalizePath(path: string): string };
  if (moves.length === 0 || moves.length > MAX_BATCH_ENTRIES) return null;
  const out: NormalizedEntry[] = [];
  for (const [index, move] of moves.entries()) {
    if ((move.page_id === undefined) === (move.from_path === undefined)) return null;
    if (move.page_id !== undefined && !PAGE_ID.test(move.page_id)) return null;
    out.push({
      index,
      pageId: move.page_id?.toLowerCase() ?? null,
      fromPath: move.from_path === undefined ? null : Page.normalizePath(move.from_path),
      toPath: Page.normalizePath(move.to_path),
      includeDescendants: move.include_descendants === true,
      createRedirect: move.create_redirect === true,
      input: move,
    });
  }
  return out;
}

/** What a preview shows of an entry the caller may not move: the request's own words, and no Page. */
const unresolvedEntry = (entry: NormalizedEntry): BatchPlanEntry => ({
  index: entry.index,
  sourcePageId: entry.pageId ? toPageId(entry.pageId) : null,
  fromPath: entry.fromPath,
  toPath: entry.toPath,
  includeDescendants: entry.includeDescendants,
  createRedirect: entry.createRedirect,
  pageCount: 0,
  visiblePageCount: 0,
  redirectPaths: [],
});

async function planEntry(crowi: Crowi, actorId: Types.ObjectId, source: Source): Promise<{ planned: BatchPlanEntry; visibleHex: string[] }> {
  const decisions = await authorizePagesRead(
    crowi,
    source.movers.map((mover) => snapshotOfEvidence(mover)),
    actorId,
    'read',
    { lifecycle: 'any' },
  );
  const visible = source.movers.filter(
    (mover) => decisions.get(objectIdHex(mover.pageId)) === 'allow' || (source.root !== null && mover.pageId.equals(source.root.pageId)),
  );
  const redirectPaths = source.entry.createRedirect
    ? visible.filter((mover) => !mapMovedPath(mover.path, source).endsWith('/')).map((mover) => mover.path)
    : [];
  const entry = {
    index: source.entry.index,
    sourcePageId: source.root?.pageId ?? null,
    fromPath: source.root ? source.rootFrom : source.entry.fromPath,
    toPath: source.rootTo,
    includeDescendants: source.includeDescendants,
    createRedirect: source.entry.createRedirect,
    pageCount: source.movers.length,
    visiblePageCount: visible.length,
    redirectPaths: redirectPaths.sort(),
  };
  return { planned: entry, visibleHex: visible.map((mover) => objectIdHex(mover.pageId)) };
}

/**
 * The plan of one batch. A refusal writes nothing and is final for the request; conflicts are
 * returned together, except that an entry the caller may not move ends the checks between entries, so nothing about
 * Pages they cannot read is told through them.
 */
export async function planBatchMove(crowi: Crowi, request: BatchMovePlanRequest): Promise<BatchPlanResult> {
  if (readRequestAuthority(crowi).mode !== 'model') return refuse({ status: 409, code: 'POLICY_MODEL_REQUIRED' });
  const entries = normalizeEntries(crowi, request.moves);
  if (!entries) return refuse({ status: 400, code: 'BATCH_MOVE_ENTRY_INVALID' });

  const actorId = request.actor._id;
  const conflicts = conflictCollector();
  const heads: HeadCache = new Map();
  const onEntry = request.onEntry ?? (async () => true);

  // ---- the sources and the permissions over them ----
  const sources: Source[] = [];
  const planned: BatchPlanEntry[] = [];
  const visible = new Set<string>();
  let held = false;
  let denied = false;
  for (const entry of entries) {
    if (!(await onEntry())) return refuse({ status: 'stopped' });
    const resolved = await resolveSource(crowi, actorId, entry, heads);
    if (resolved.kind === 'refused') {
      denied = true;
      conflicts.add(resolved.code, [entry.index], null);
      planned.push(unresolvedEntry(entry));
      continue;
    }
    held ||= resolved.held;
    sources.push(resolved.source);
    const resolvedEntry = await planEntry(crowi, actorId, resolved.source);
    planned.push(resolvedEntry.planned);
    for (const hex of resolvedEntry.visibleHex) visible.add(hex);
  }
  const unplanned = (): BatchPlanResult => ({
    ok: true,
    plan: { entries: planned, movers: [], stubs: [], conflicts: conflicts.list(), previewToken: null },
  });
  if (denied) return unplanned();
  if (held) return refuse({ status: 409, code: 'PAGE_TRANSITION_IN_PROGRESS' });
  // ---- the size limit ----
  if (sources.reduce((sum, source) => sum + source.movers.length, 0) > MAX_BATCH_PAGES) return refuse({ status: 400, code: 'BATCH_MOVE_TOO_LARGE' });

  // ---- conflicts between sources and between paths ----
  checkSources(sources, conflicts);
  const rows: PathRow[] = sources.flatMap((source) =>
    source.movers.map((mover) => {
      const to = mapMovedPath(mover.path, source);
      return {
        source,
        pageHex: objectIdHex(mover.pageId),
        from: mover.path,
        to,
        createsStub: source.entry.createRedirect && !to.endsWith('/'),
      };
    }),
  );
  checkPaths(crowi, sources, rows, conflicts);

  // ---- each entry's own single-move plan ----
  const evidenceOf = new Map(sources.flatMap((source) => source.movers.map((mover) => [objectIdHex(mover.pageId), mover] as const)));
  const movingPageIds = [...evidenceOf.values()].map((mover) => mover.pageId);
  const movingHex: ReadonlySet<string> = new Set(evidenceOf.keys());
  const plans: { index: number; plan: MovePlan }[] = [];
  const movers = new Map<string, BatchPlanMover>();
  const stubs = new Map<string, BatchPlanStub>();
  for (const source of sources) {
    if (!(await onEntry())) return refuse({ status: 'stopped' });
    const { entry, root } = source;
    const built = await buildMovePlan(crowi, {
      command: root && !source.includeDescendants ? 'rename' : 'subtree-rename',
      actor: request.actor,
      pageId: root?.pageId ?? null,
      oldPath: root ? null : (entry.fromPath as string),
      newPath: entry.toPath,
      includeDescendants: source.includeDescendants,
      createRedirect: entry.createRedirect,
      strategy: null,
      movingPageIds,
    });
    if (!built.ok) {
      const { refusal } = built;
      if (refusal.status === 409 && refusal.code === 'PAGE_TRANSITION_IN_PROGRESS') return refuse({ status: 409, code: refusal.code });
      addRefusal(refusal, entry, conflicts);
      if (refusal.status === 404 || refusal.status === 403) continue;
      const landings = rows.filter((row) => row.source === source).map((row) => row.to);
      const twins = await checkDestinationTwins(crowi, { actorId, entry, landings, movingHex, conflicts });
      // A twin the plan saw and this read does not: it changed in between, and the entry is still refused.
      if (twins === 'none' && refusal.status === 400 && refusal.body.error.code === 'PAGE_TWIN_EXISTS') {
        conflicts.add('BATCH_MOVE_DESTINATION_TWIN', [entry.index], entry.input.to_path);
      }
      continue;
    }
    const { plan } = built;
    plans.push({ index: entry.index, plan });
    if (!preservesAccess(plan)) conflicts.add('BATCH_MOVE_ACCESS_CHANGE', [entry.index], entry.input.to_path);
    const landings = plan.pages.filter((page) => page.class === 'mover').map((page) => page.toPath);
    await checkDestinationTwins(crowi, { actorId, entry, landings, movingHex, conflicts });

    for (const page of plan.pages) {
      if (page.class !== 'mover') continue;
      const hex = objectIdHex(page.pageId);
      let evidence = evidenceOf.get(hex);
      if (!evidence) {
        const read = await readEvidence(crowi, page.pageId);
        if (!read || read === 'malformed') continue;
        evidence = read;
      }
      movers.set(hex, {
        pageId: page.pageId,
        entryIndex: entry.index,
        subtree: source.includeDescendants,
        fromPath: page.path,
        toPath: page.toPath,
        createsStub: entry.createRedirect && !page.toPath.endsWith('/'),
        visible: visible.has(hex),
        expected: {
          ...expectedOf(evidence),
          path: page.path,
          generation: page.generation,
          revision: page.revision ? toPageId(page.revision) : null,
          pointer: page.pointer ? toPageId(page.pointer) : null,
          status: page.status,
        },
      });
    }
    for (const stub of [...(plan.occupant ? [plan.occupant] : []), ...plan.replacedStubs]) {
      const evidence = await readEvidence(crowi, stub.pageId);
      if (!evidence || evidence === 'malformed' || !evidence.effectiveAccessPolicyId) continue;
      const head = await headOf(crowi, heads, evidence.effectiveAccessPolicyId);
      stubs.set(objectIdHex(stub.pageId), {
        pageId: stub.pageId,
        entryIndex: entry.index,
        path: stub.path,
        expected: expectedOf(evidence),
        policyHeadRevision: head?.headRevision ?? null,
      });
    }
  }
  for (const pair of anchorCoverConflicts(plans)) {
    conflicts.add('BATCH_MOVE_ACCESS_CHANGE', pair, entries[pair[0]].input.to_path);
  }

  // ---- the size limit, with every Page the plans move ----
  if (movers.size > MAX_BATCH_PAGES) return refuse({ status: 400, code: 'BATCH_MOVE_TOO_LARGE' });

  // ---- the plan and its token ----
  const plan: BatchMovePlan = {
    entries: planned,
    movers: [...movers.values()],
    stubs: [...stubs.values()],
    conflicts: conflicts.list(),
    previewToken: null,
  };
  if (plan.conflicts.length === 0) {
    plan.previewToken = batchPreviewTokenOf({
      actorId,
      entries,
      planTokens: plans.map((entry) => entry.plan.previewToken),
      movers: plan.movers,
      stubs: plan.stubs,
    });
  }
  return { ok: true, plan };
}

/** The wire preview of a plan. */
export function toBatchMovePreview(plan: BatchMovePlan): BatchMovePreview {
  const canExecute = plan.conflicts.length === 0;
  return {
    notice: BATCH_MOVE_HIDDEN_PAGES_NOTICE,
    canExecute,
    previewToken: plan.previewToken,
    accessChange: canExecute ? 'none' : null,
    limits: {
      maxEntries: MAX_BATCH_ENTRIES,
      maxPages: MAX_BATCH_PAGES,
      entries: plan.entries.length,
      pages: plan.entries.reduce((sum, entry) => sum + entry.visiblePageCount, 0),
    },
    entries: plan.entries.map((entry) => ({
      index: entry.index,
      source: { pageId: hexOrNull(entry.sourcePageId), path: entry.fromPath },
      toPath: entry.toPath,
      includeDescendants: entry.includeDescendants,
      createRedirect: entry.createRedirect,
      pageCount: entry.visiblePageCount,
      redirectPaths: entry.redirectPaths,
    })),
    conflicts: plan.conflicts,
  };
}
