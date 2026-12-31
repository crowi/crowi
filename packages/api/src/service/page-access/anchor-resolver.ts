import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { CREATION_MARKER_KIND } from 'src/models/access-components';
import { type AuthorizationReadBudget, guarded, isObjectId, readBudgetMaxTimeMs, SnapshotIntegrityError } from 'src/models/authorization-model-support';
import { type CanonicalPageAccessBinding, objectIdHex } from 'src/models/page-access-canonical';
import { type PolicySnapshotHead, readCurrentPolicy, readPageScopePoliciesByAnchors, readPolicyByScope } from 'src/models/page-access-policy';
import { readSnapshotManifest } from 'src/models/page-access-snapshot-manifest';
import { isLegacyPageGrantedFor, STATUS_DELETED } from 'src/models/page-visibility';
import { escapeRegExp } from 'src/util/regex';
import { type AccessContext, AuthorizationUnstableError, type Decision, getPageAuthorizationService } from '../page-authorization';
import { readRequestAuthority } from '../page-authorization-evaluator';
import { readEffectiveBindings } from './default-overlay';

/**
 * Where an authorization pointer comes from (R-1), which Pages an anchor governs (R-2), and the structural check an
 * operation that moves pointers makes about the policies it changes (R-3). Everything is read from the primary.
 *
 * An anchor is a real Page whose pointer names its own page-scope policy. A policy row without a Page pointing at
 * it is a retained policy, not an anchor; a redirect stub, a trashed Page and a creation still at its internal path
 * are never ancestors. A candidate whose pointer cannot be read is not guessed past: the resolution is unavailable,
 * never the root.
 */

const REGION_BATCH = 100;

export type ResolvedAnchor = Readonly<{
  kind: 'root' | 'anchor';
  anchorPageId: Types.ObjectId | null;
  anchorPath: string | null;
  policy: PolicySnapshotHead;
  /** The canonical binding digest of the head's complete manifest. */
  manifestDigest: string;
}>;

export type AnchorResolution =
  | { kind: 'ok'; anchor: ResolvedAnchor }
  | {
      kind: 'unavailable';
      code: 'pointer-missing' | 'policy-missing' | 'null-head' | 'invalid-epoch' | 'manifest-incomplete' | 'root-missing' | 'scope-mismatch';
    };

/** The path a segment comparison works on: no trailing slash, the root as the empty string. */
export const segmentBase = (path: string): string => (path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path === '/' ? '' : path);

/**
 * The top page `/`: it never holds a page-scope policy of its own, its access is the root policy. Every path that
 * could leave a page-scope pointer on it refuses with `ROOT_PAGE_FOLLOWS_DEFAULT`.
 */
export const isTopPagePath = (path: string): boolean => segmentBase(path) === '';
export const ROOT_PAGE_FOLLOWS_DEFAULT = 'root-page-follows-default';

/** Whether `path` is `base`, its portal twin, or below it at a segment boundary (`/a/b`, `/a/b/`, `/a/b/x`; never `/a/bc`). */
export function isWithinSegment(path: string, root: string): boolean {
  const base = segmentBase(root);
  if (base === '') return true;
  return path === base || path.startsWith(`${base}/`);
}

/**
 * Whether the anchor at `coverPath` takes `path` out of a wider region: `path` lies in its segment, the two are not
 * twins (a Page and its portal never cover each other), and `coverPath` is not a Page whose portal twin is also among
 * `anchorPaths` (then the portal governs what lies below, and the Page only itself).
 */
export function anchorCovers(path: string, coverPath: string, anchorPaths: ReadonlySet<string>): boolean {
  if (segmentBase(path) === segmentBase(coverPath) || !isWithinSegment(path, coverPath)) return false;
  return coverPath.endsWith('/') || !anchorPaths.has(`${coverPath}/`);
}

/**
 * The same region as a query condition on `field` that an index on it can bound. MongoDB derives no bounds from the
 * alternation in `segmentRegex`, so that reads the whole index. `0` is the character after `/`.
 */
export const segmentFilter = (field: string, root: string): Record<string, unknown> => {
  const base = segmentBase(root);
  if (base === '') return { [field]: { $regex: '^/' } };
  return { $or: [{ [field]: base }, { [field]: { $gte: `${base}/`, $lt: `${base}0` } }] };
};

/** The regular expression of the same region, for a primary query. */
export const segmentRegex = (root: string): string => {
  const base = segmentBase(root);
  return base === '' ? '^/' : `^${escapeRegExp(base)}(?:/|$)`;
};

/** Every proper ancestor and the path itself, each with its portal twin, deepest first. */
export function anchorCandidatePaths(path: string): string[] {
  const base = segmentBase(path);
  if (base === '') return [];
  const parts = base.split('/').filter((part) => part.length > 0);
  const out: string[] = [];
  for (let depth = parts.length; depth >= 1; depth--) {
    const prefix = `/${parts.slice(0, depth).join('/')}`;
    out.push(`${prefix}/`, prefix);
  }
  return out;
}

const depthOf = (path: string): number =>
  segmentBase(path)
    .split('/')
    .filter((part) => part.length > 0).length;

type CandidateRow = {
  _id: Types.ObjectId;
  path: string;
  redirectTo?: unknown;
  status?: unknown;
  effectiveAccessPolicyId?: unknown;
  accessPolicyTransition?: { kind?: unknown } | null;
};

/** Validate a head for use as a pointer target: a revision, a usable epoch and a complete manifest. */
async function validatedHead(
  crowi: Crowi,
  head: PolicySnapshotHead,
): Promise<{ kind: 'ok'; digest: string } | Extract<AnchorResolution, { kind: 'unavailable' }>> {
  if (head.headRevision === null) return { kind: 'unavailable', code: 'null-head' };
  if (!Number.isInteger(head.authorizationEpoch) || head.authorizationEpoch < 1) return { kind: 'unavailable', code: 'invalid-epoch' };
  const manifest = await readSnapshotManifest(crowi, { policyId: head._id, policyRevision: head.headRevision });
  if (!manifest || manifest.state !== 'complete') return { kind: 'unavailable', code: 'manifest-incomplete' };
  return { kind: 'ok', digest: manifest.bindingDigest };
}

async function readRootAnchor(crowi: Crowi): Promise<AnchorResolution> {
  let root: PolicySnapshotHead | null;
  try {
    root = await readPolicyByScope(crowi, { kind: 'root' });
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return { kind: 'unavailable', code: 'scope-mismatch' };
    throw err;
  }
  if (!root) return { kind: 'unavailable', code: 'root-missing' };
  const valid = await validatedHead(crowi, root);
  if (valid.kind !== 'ok') return valid;
  return { kind: 'ok', anchor: Object.freeze({ kind: 'root', anchorPageId: null, anchorPath: null, policy: root, manifestDigest: valid.digest }) };
}

/** Whether a stored row can be an ancestor at all: a real, live Page that is not a creation waiting at its internal path. */
const canBeAncestor = (row: CandidateRow): boolean =>
  (row.redirectTo === undefined || row.redirectTo === null) &&
  row.status !== STATUS_DELETED &&
  !(row.accessPolicyTransition && row.accessPolicyTransition.kind === CREATION_MARKER_KIND);

/**
 * R-1: the anchor governing `path` — the deepest real Page on the path (the path itself included) whose pointer
 * names its own page-scope policy, or the root when there is none. Missing intermediate Pages are skipped. Between a
 * Page and its portal twin at the same depth the longer stored path wins. `ignoreAnchorPageIds` resolves as though
 * those Pages were not anchors (the inherited source a removal would land on).
 */
export async function resolveNearestAnchor(crowi: Crowi, path: string, opts: { ignoreAnchorPageIds?: readonly string[] } = {}): Promise<AnchorResolution> {
  const candidates = anchorCandidatePaths(path);
  if (candidates.length === 0) return readRootAnchor(crowi);
  const ignored = new Set((opts.ignoreAnchorPageIds ?? []).map((id) => id.toLowerCase()));

  const rows = (await guarded('page', () =>
    crowi
      .model('Page')
      .collection.find(
        { path: { $in: candidates } },
        {
          projection: { _id: 1, path: 1, redirectTo: 1, status: 1, effectiveAccessPolicyId: 1, 'accessPolicyTransition.kind': 1 },
          readPreference: 'primary',
        },
      )
      .toArray(),
  )) as unknown as CandidateRow[];

  const live = rows
    .filter((row) => canBeAncestor(row) && !ignored.has(objectIdHex(row._id)))
    .sort((a, b) => depthOf(b.path) - depthOf(a.path) || b.path.length - a.path.length);
  const model = readRequestAuthority(crowi).mode === 'model';

  for (const row of live) {
    if (!isObjectId(row.effectiveAccessPolicyId)) {
      // An ancestor without a pointer is not stepped past under model authority. The Page at the path itself is what
      // the resolution is for (a creation seeding its pointer), and legacy authority resolves through Pages the
      // backfill has not reached yet.
      if (model && row.path !== path) return { kind: 'unavailable', code: 'pointer-missing' };
      continue;
    }
    const policyId = row.effectiveAccessPolicyId;
    let head: PolicySnapshotHead | null;
    try {
      head = await readCurrentPolicy(crowi, policyId);
    } catch (err) {
      if (err instanceof SnapshotIntegrityError) return { kind: 'unavailable', code: 'scope-mismatch' };
      throw err;
    }
    // A pointer that names nothing: whether this Page is an anchor cannot be told, and it is not skipped over.
    if (!head) return { kind: 'unavailable', code: 'policy-missing' };
    if (!head.anchorPageId || !head.anchorPageId.equals(row._id)) continue;
    const valid = await validatedHead(crowi, head);
    if (valid.kind !== 'ok') return valid;
    return {
      kind: 'ok',
      anchor: Object.freeze({ kind: 'anchor', anchorPageId: row._id, anchorPath: row.path, policy: head, manifestDigest: valid.digest }),
    };
  }
  return readRootAnchor(crowi);
}

/** The anchor a Page is right now: its pointer names its own page-scope policy. A retained policy row alone is not. */
export async function readOwnAnchorPolicy(
  crowi: Crowi,
  page: { _id: Types.ObjectId; effectiveAccessPolicyId: Types.ObjectId | null },
): Promise<PolicySnapshotHead | null> {
  if (!page.effectiveAccessPolicyId) return null;
  const head = await readCurrentPolicy(crowi, page.effectiveAccessPolicyId);
  return head?.anchorPageId?.equals(page._id) ? head : null;
}

/** A Page's own page-scope policy row, which it may or may not be following; `unreadable` when its stored scope is broken. */
export type OwnPagePolicy = { kind: 'none' } | { kind: 'ok'; head: PolicySnapshotHead } | { kind: 'unreadable' };

export async function readOwnPagePolicy(crowi: Crowi, pageId: Types.ObjectId): Promise<OwnPagePolicy> {
  try {
    const head = await readPolicyByScope(crowi, { kind: 'page', anchorPageId: pageId });
    return head ? { kind: 'ok', head } : { kind: 'none' };
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return { kind: 'unreadable' };
    throw err;
  }
}

/**
 * The head a recovery repair's fixed target resolves to now: the Page's own page-scope policy when that is the target,
 * otherwise the nearest anchor above the Page. The top page never takes a policy of its own.
 */
export async function resolveRepairTarget(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; path: string; policyId: Types.ObjectId },
): Promise<{ kind: 'ok'; policy: PolicySnapshotHead } | { kind: 'unavailable' }> {
  const own = isTopPagePath(input.path) ? { kind: 'none' as const } : await readOwnPagePolicy(crowi, input.pageId);
  if (own.kind === 'ok' && own.head._id.equals(input.policyId)) {
    return (await validatedHead(crowi, own.head)).kind === 'ok' ? { kind: 'ok', policy: own.head } : { kind: 'unavailable' };
  }
  const resolved = await resolveNearestAnchor(crowi, input.path, { ignoreAnchorPageIds: [objectIdHex(input.pageId)] });
  return resolved.kind === 'ok' ? { kind: 'ok', policy: resolved.anchor.policy } : { kind: 'unavailable' };
}

// ---------------------------------------------------------------------------------------------
// R-2: the region an anchor governs
// ---------------------------------------------------------------------------------------------

export type RegionMember = Readonly<{
  _id: Types.ObjectId;
  kind: 'page' | 'creation';
  /** The stored path; a creation still sits at its internal path. */
  path: string;
  /** The path a member is governed by: its stored path, or a creation's requested path. */
  governingPath: string;
  effectiveAccessPolicyId: Types.ObjectId | null;
}>;

type RegionRow = {
  _id: Types.ObjectId;
  path: string;
  effectiveAccessPolicyId?: unknown;
  creationReceipt?: { state?: unknown; requestedPath?: unknown } | null;
  accessPolicyTransition?: { kind?: unknown } | null;
};

/** The anchor Pages inside a region (other than its own root), so the scan can leave their subtrees alone. */
export async function nestedAnchors(crowi: Crowi, rootPath: string, rootPageId: Types.ObjectId | null): Promise<{ _id: Types.ObjectId; path: string }[]> {
  const rows = (await guarded('page', () =>
    crowi
      .model('Page')
      .collection.find(
        { ...segmentFilter('path', rootPath), redirectTo: null, status: { $ne: STATUS_DELETED }, effectiveAccessPolicyId: { $type: 'objectId' } },
        { projection: { _id: 1, path: 1, effectiveAccessPolicyId: 1 }, readPreference: 'primary' },
      )
      .toArray(),
  )) as unknown as { _id: Types.ObjectId; path: string; effectiveAccessPolicyId: Types.ObjectId }[];
  const candidates = rows.filter((row) => !(rootPageId && row._id.equals(rootPageId)));
  if (candidates.length === 0) return [];
  const policies = await readPageScopePoliciesByAnchors(
    crowi,
    candidates.map((row) => row._id),
  );
  const anchored = new Set(policies.map((head) => `${objectIdHex(head.anchorPageId as Types.ObjectId)}:${objectIdHex(head._id)}`));
  return candidates
    .filter((row) => anchored.has(`${objectIdHex(row._id)}:${objectIdHex(row.effectiveAccessPolicyId)}`))
    .map((row) => ({ _id: row._id, path: row.path }));
}

/**
 * One batch of R-2's region in `_id` order: the real Pages whose stored path is the root, its portal twin or below
 * it at a segment boundary, together with the prepared creations whose requested path is — one query and one
 * cursor, so a creation that publishes between batches is seen exactly once on one side. Redirect stubs and trash
 * are not members. With `excludeNestedAnchors` the subtrees of other anchors inside the region are left out (an
 * install or a removal never re-points a Page another anchor governs).
 */
export async function scanRegion(
  crowi: Crowi,
  input: {
    rootPath: string;
    rootPageId?: Types.ObjectId | null;
    excludeNestedAnchors?: boolean;
    /** The region's nested anchors, when the caller already read them for this scan. */
    nestedAnchors?: readonly { path: string }[];
    after: Types.ObjectId | null;
    limit?: number;
    /** Caps the batch query's server time; without it the query runs uncapped. */
    budget?: AuthorizationReadBudget;
  },
): Promise<{ members: RegionMember[]; next: Types.ObjectId | null }> {
  const limit = Math.min(input.limit ?? REGION_BATCH, REGION_BATCH);
  const filter: Record<string, unknown> = {
    $or: [
      { ...segmentFilter('path', input.rootPath), redirectTo: null, status: { $ne: STATUS_DELETED } },
      { 'creationReceipt.state': 'prepared', ...segmentFilter('creationReceipt.requestedPath', input.rootPath) },
    ],
  };
  if (input.after) filter._id = { $gt: input.after };
  const maxTimeMS = input.budget ? readBudgetMaxTimeMs(input.budget) : undefined;
  const rows = (await guarded(
    'page',
    () =>
      crowi
        .model('Page')
        .collection.find(filter, {
          projection: {
            _id: 1,
            path: 1,
            effectiveAccessPolicyId: 1,
            'creationReceipt.state': 1,
            'creationReceipt.requestedPath': 1,
            'accessPolicyTransition.kind': 1,
          },
          sort: { _id: 1 },
          limit: limit + 1,
          readPreference: 'primary',
          ...(maxTimeMS === undefined ? {} : { maxTimeMS }),
        })
        .toArray(),
    input.budget,
  )) as unknown as RegionRow[];
  const batch = rows.slice(0, limit);
  const nested = input.excludeNestedAnchors
    ? (input.nestedAnchors ?? (await nestedAnchors(crowi, input.rootPath, input.rootPageId ?? null))).map((anchor) => anchor.path)
    : [];
  const rootPageId = input.rootPageId ?? null;
  const rootBase = segmentBase(input.rootPath);
  // The root's portal twin, when it is an anchor too, shares the root's segment. R-1 gives what lies below to the
  // longer twin, so `/a/` takes the whole segment but the root `/a` itself, while `/a` takes only its own path.
  const governedByNested = (path: string, anchorPath: string): boolean => {
    if (!rootPageId || segmentBase(anchorPath) !== rootBase) return isWithinSegment(path, anchorPath);
    return anchorPath.endsWith('/') ? path !== input.rootPath && isWithinSegment(path, anchorPath) : path === anchorPath;
  };

  const members: RegionMember[] = [];
  for (const row of batch) {
    const prepared = row.creationReceipt?.state === 'prepared' && typeof row.creationReceipt.requestedPath === 'string';
    const governingPath = prepared ? (row.creationReceipt?.requestedPath as string) : row.path;
    const isRoot = rootPageId !== null && row._id.equals(rootPageId);
    if (!isRoot && nested.some((anchorPath) => governedByNested(governingPath, anchorPath))) continue;
    members.push(
      Object.freeze({
        _id: row._id,
        kind: prepared ? 'creation' : 'page',
        path: row.path,
        governingPath,
        effectiveAccessPolicyId: isObjectId(row.effectiveAccessPolicyId) ? row.effectiveAccessPolicyId : null,
      }),
    );
  }
  const last = batch[batch.length - 1];
  return { members, next: rows.length > limit && last ? last._id : null };
}

// ---------------------------------------------------------------------------------------------
// R-3: the structural check
// ---------------------------------------------------------------------------------------------

export type StructuralTarget = Readonly<{
  /** The policy a member is governed by before the operation, when model authority decides. */
  policy?: PolicySnapshotHead;
  /** `policy`'s bindings when the caller already read and verified them; read here otherwise. */
  bindings?: readonly CanonicalPageAccessBinding[];
  /** The member's own legacy ACL, when legacy authority decides. */
  legacy?: { grant: number | null; creator: Types.ObjectId | null; grantedUsers: readonly Types.ObjectId[] };
}>;

export type StructuralDecision = { kind: 'allow' } | { kind: 'deny'; decision: Exclude<Decision, 'allow'> } | { kind: 'unavailable'; code: string };

/**
 * R-3: whether the actor may change the pointer of everything an operation touches. Under model authority every
 * distinct pre-change policy must give the actor MANAGE, decided on the actor's own principals (never a link claim,
 * never the admin flag). Under legacy authority each member's own ACL is applied with the existing legacy rule; no
 * model policy is required. A policy whose grants cannot be verified stops the check.
 */
export async function authorizeStructuralPolicy(
  crowi: Crowi,
  input: { actorId: Types.ObjectId; targets: readonly StructuralTarget[] },
): Promise<StructuralDecision> {
  const authority = readRequestAuthority(crowi);
  if (authority.mode === 'legacy') {
    for (const target of input.targets) {
      if (!target.legacy) continue;
      if (!isLegacyPageGrantedFor(target.legacy, input.actorId)) return { kind: 'deny', decision: 'deny-forbidden' };
    }
    return { kind: 'allow' };
  }

  const context = await resolveActorContext(crowi, input.actorId);
  if (!context) return { kind: 'deny', decision: 'deny-hidden' };

  const seen = new Set<string>();
  for (const target of input.targets) {
    const head = target.policy;
    if (!head) continue;
    const key = `${objectIdHex(head._id)}:${head.headRevision}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let bindings: readonly CanonicalPageAccessBinding[];
    if (target.bindings) bindings = target.bindings;
    else {
      try {
        bindings = await readEffectiveBindings(crowi, head);
      } catch (err) {
        if (err instanceof SnapshotIntegrityError) return { kind: 'unavailable', code: err.code };
        throw err;
      }
    }
    const decision = await decideActorManage(crowi, context, bindings);
    if (decision !== 'allow') return { kind: 'deny', decision };
  }
  return { kind: 'allow' };
}

/** The actor's own access context for a MANAGE decision, or `null` when the actor no longer resolves. An unstable read throws. */
async function resolveActorContext(crowi: Crowi, actorId: Types.ObjectId): Promise<AccessContext | null> {
  const resolved = await getPageAuthorizationService(crowi).resolveAccessContext(actorId, { kind: 'page', pageIds: [] });
  if (resolved.kind === 'unstable') throw new AuthorizationUnstableError();
  return resolved.kind === 'ok' ? resolved.context : null;
}

/** MANAGE under `bindings` on the actor's own principals: its Roles, `everyone` and an exact user override; never a link claim, never the admin flag. */
const decideActorManage = (crowi: Crowi, context: AccessContext, bindings: readonly CanonicalPageAccessBinding[]): Promise<Decision> =>
  getPageAuthorizationService(crowi).decidePolicyLevel(bindings, context, 'manage');

/**
 * Whether `actorId` would hold MANAGE under bindings it has not published yet, decided as R-3 decides it. Under legacy
 * authority the actor has no model MANAGE to lose. An actor that no longer resolves is answered `false`, so a
 * destructive confirmation asks rather than skips.
 */
export async function actorManagesBindings(crowi: Crowi, actorId: Types.ObjectId, bindings: readonly CanonicalPageAccessBinding[]): Promise<boolean> {
  if (readRequestAuthority(crowi).mode !== 'model') return true;
  const context = await resolveActorContext(crowi, actorId);
  return context !== null && (await decideActorManage(crowi, context, bindings)) === 'allow';
}

/** The bindings that decide under a head (the default composed in for a marked one), or `null` when they cannot be trusted. */
export async function readVerifiedBindings(crowi: Crowi, head: PolicySnapshotHead): Promise<readonly CanonicalPageAccessBinding[] | null> {
  try {
    return await readEffectiveBindings(crowi, head);
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return null;
    throw err;
  }
}

/**
 * R-4: every stored Page (live, trashed or a redirect stub) other than `excludePageId` whose pointer names
 * `policyId`, from the primary. Bounded: only the count and a capped id list are kept, and nothing about the
 * referencing Pages leaves this service.
 */
export async function listPolicyReferences(
  crowi: Crowi,
  input: { policyId: Types.ObjectId; excludePageId: Types.ObjectId; limit?: number },
): Promise<{ count: number; pageIds: Types.ObjectId[] }> {
  const limit = input.limit ?? 4096;
  const Page = crowi.model('Page');
  const filter = { effectiveAccessPolicyId: input.policyId, _id: { $ne: input.excludePageId } };
  const [count, rows] = await Promise.all([
    guarded('page', () => Page.collection.countDocuments(filter, { readPreference: 'primary' })),
    guarded('page', () =>
      Page.collection.find(filter, { projection: { _id: 1 }, sort: { _id: 1 }, limit, readPreference: 'primary' }).toArray(),
    ) as Promise<unknown> as Promise<{ _id: Types.ObjectId }[]>,
  ]);
  return { count, pageIds: rows.map((row) => row._id) };
}
