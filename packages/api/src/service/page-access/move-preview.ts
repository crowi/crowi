import { createHmac, timingSafeEqual } from 'node:crypto';
import { hasControlCharOrLoneSurrogate, type MovePreview, type MoveStrategy } from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { nullOrValue } from 'src/models/access-components';
import { canonicalJson, isRecord, SnapshotIntegrityError } from 'src/models/authorization-model-support';
import { type PageDocument, revertDeletedPageName } from 'src/models/page';
import { objectIdHex } from 'src/models/page-access-canonical';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { isTransitionalPageStatus, STATUS_DELETED } from 'src/models/page-visibility';
import { readPointerOperationGate } from 'src/models/pointer-operation-gate';
import type { UserDocument } from 'src/models/user';
import { findActiveUserIdsPrimary } from 'src/models/user';
import { resolveSignedTokenSecret } from 'src/util/signed-token-factory';
import { AuthorizationUnstableError, type Decision, getPageAuthorizationService, snapshotOfEvidence } from '../page-authorization';
import {
  loadRawPageVersionEvidence,
  loadRawPageVersionEvidenceMany,
  PageEvidenceMalformedError,
  type PageVersionEvidence,
  readRequestAuthority,
} from '../page-authorization-evaluator';
import { authorizePagesRead } from '../page-authorization-read';
import { authorizePageMutation } from '../page-authorization-write';
import {
  authorizeStructuralPolicy,
  isTopPagePath,
  isWithinSegment,
  nestedAnchors,
  type RegionMember,
  type ResolvedAnchor,
  readOwnAnchorPolicy,
  readVerifiedBindings,
  resolveNearestAnchor,
  type StructuralTarget,
  scanRegion,
  segmentBase,
} from './anchor-resolver';
import { followsDefaultOwnerOf, isFollowsDefaultHead } from './default-overlay';
import { findOverlappingPendingTopology } from './pointer-operation';
import { type DestructiveReason, destructiveConfirmationFor, isLegacyPublicGrant, type UnvalidatedBinding, validateCopiedBindings } from './policy-bindings';
import { isPreviousOwnersPage, resolveUserHomeOwner, userHomeNameOf, withOwnerBinding } from './user-home-access';

/**
 * M: what a path operation would do, decided the same way for its preview and for its execute. A plan names the
 * Pages the operation moves and the Pages whose pointer it changes (the source Pages a single rename or a trash leaves
 * behind, the destination Pages a moved anchor takes over), the rule each final follows, whether the move changes its
 * permission scope, the strategy it may take, and — under model authority — the token that binds an execute to exactly
 * this plan. Building a plan writes nothing.
 *
 * Legacy authority keeps the command's existing set (the Pages the caller can list under the path) and its existing
 * ACL rules: there is no strategy, no token and no confirmation, and every changed Page ends with no pointer.
 */

export type MoveCommand = 'rename' | 'subtree-rename' | 'trash' | 'restore';

export interface MovePlanRequest {
  command: MoveCommand;
  actor: UserDocument;
  /** The Page moved (its whole subtree with `includeDescendants`); null for a folder moved by path. */
  pageId: Types.ObjectId | null;
  /** The folder a path-form subtree move starts from. */
  oldPath: string | null;
  /** Where a rename or a subtree move goes; a trash and a restore derive it. */
  newPath: string | null;
  includeDescendants: boolean;
  createRedirect: boolean;
  strategy: MoveStrategy | null;
  /**
   * Pages a surrounding batch moves at the same time (this request's own included). Every question about the
   * destination treats them as already gone; the source parent and the remainder scan keep the tree as it stands.
   */
  movingPageIds?: readonly Types.ObjectId[];
}

export type MovePlanPageClass = 'mover' | 'remainder' | 'absorption';

/** One Page the plan moves or re-points, as it reads now. */
export interface MovePlanPage {
  pageId: Types.ObjectId;
  path: string;
  toPath: string;
  status: string | null;
  revision: string | null;
  generation: number;
  pointer: string | null;
  class: MovePlanPageClass;
  /** The Page is an anchor now (its pointer names its own page policy). */
  anchor: boolean;
  /** An anchor's own policy head revision as the plan read it; null for any other Page. */
  anchorRevision: string | null;
  readable: boolean;
}

/** The fixed rule every marked Page's final follows. Policy ids as lowercase hex. */
export interface MovePlanRule {
  /** Every moved Page ends at this policy; null keeps each one's own pointer. */
  movedTarget: string | null;
  /** A Page left at the source that pointed at `remainderFrom` ends at `remainderTo`. */
  remainderFrom: string | null;
  remainderTo: string | null;
  /**
   * A path whose region the moved anchor still governs after the move; a Page the remainder rule reaches inside it keeps
   * `remainderFrom`. Set only when the move stays in one scope (renaming `/a` to `/a/`, `/a/b` to `/a`, `/a` to
   * `/a/sub`): the source parent is then an ancestor of the destination too, so the moved anchor is the nearest one.
   * Across scopes a Page inside the destination sits below a source parent deeper than it, which stays its nearest.
   */
  remainderKeptWithin: string | null;
  /** A Page at the destination that pointed at `absorptionFrom` ends at `absorptionTo`. */
  absorptionFrom: string | null;
  absorptionTo: string | null;
}

/** The one head a move that keeps the root's own grants installs on the root (when the root is not an anchor yet). */
export interface MovePlanPublish {
  /** The retained page-scope policy of the root, reused; null when a new policy row is inserted. */
  retainedPolicyId: Types.ObjectId | null;
  expectedHeadRevision: string | null;
  bindings: UnvalidatedBinding[];
  /** The policy the root inherited the bindings from, at the revision they were copied from: the history entry's `before`. */
  source: { policyId: Types.ObjectId; headRevision: string | null };
  /** The root's own policy is rewritten where it is: it moves no Page's pointer. */
  rewritesOwn?: true;
  /** The rewrite changes individual permissions the Page already had, which history records as an update. */
  replacesOwn?: true;
}

export interface MovePlan {
  mode: 'legacy' | 'model';
  command: MoveCommand;
  rootPageId: Types.ObjectId | null;
  /** The root's path before and after; for a folder moved by path, the folder bases. */
  rootFrom: string;
  rootTo: string;
  fromBase: string;
  toBase: string;
  includeDescendants: boolean;
  createRedirect: boolean;
  strategy: MoveStrategy | null;
  sameScope: boolean;
  pages: MovePlanPage[];
  /** The redirect stub the move replaces at its destination, as it reads now. */
  occupant: { pageId: Types.ObjectId; path: string; redirectTo: string; generation: number; pointer: string | null } | null;
  /** The redirect stubs a subtree move replaces at its members' destinations, as they read now, by id. */
  replacedStubs: { pageId: Types.ObjectId; path: string; redirectTo: string; generation: number; pointer: string | null }[];
  rule: MovePlanRule;
  /** The head revision of `rule.movedTarget` as the plan read it; null when there is no target or the accept creates its revision. */
  movedTargetRevision: string | null;
  publish: MovePlanPublish | null;
  allowedStrategies: MovePreview['allowedStrategies'];
  effects: MovePreview['effects'];
  visiblePageCount: number;
  visibleAnchorCount: number;
  canExecute: boolean;
  /** The canonical digest of the targets as they read now (ids, paths, statuses, content revisions, generations, pointers). */
  targetsDigest: string;
  previewToken: string | null;
  confirmation: MovePreview['confirmation'];
}

export type HierarchyRefusal =
  | { status: 404 }
  | { status: 403 }
  | { status: 400; body: { error: { code: string; message: string; conflicts?: { path: string; reasons: string[] }[] } } }
  | { status: 409; code: 'AUTHORIZATION_OPERATION_IN_PROGRESS' | 'POLICY_UNUSABLE' | 'PAGE_TRANSITION_IN_PROGRESS' | 'ROOT_PAGE_FOLLOWS_DEFAULT' };

export type MovePlanResult = { ok: true; plan: MovePlan } | { ok: false; refusal: HierarchyRefusal };

const refuse = (refusal: HierarchyRefusal): MovePlanResult => ({ ok: false, refusal });
const badRequestRefusal = (code: string, message: string, conflicts?: { path: string; reasons: string[] }[]): HierarchyRefusal => ({
  status: 400,
  body: { error: conflicts ? { code, message, conflicts } : { code, message } },
});
const badRequest = (...args: Parameters<typeof badRequestRefusal>): MovePlanResult => refuse(badRequestRefusal(...args));

const TREE_DESTINATION_MESSAGE = 'Some pages cannot be moved to the destination path.';

/** The refusal of every request that would leave the top page `/` with a grant other than public. */
export const TOP_PAGE_GRANT_PUBLIC_ONLY_ERROR = { code: 'TOP_PAGE_GRANT_PUBLIC_ONLY', message: 'The top page is always public.' } as const;

/** Whether a Page holding `grant` would arrive at `toPath` as a top page `/` that is not public. */
export const landsNonPublicOnTopPage = (toPath: string, grant: unknown): boolean => isTopPagePath(toPath) && !isLegacyPublicGrant(grant);

/** A restore takes only a Page that is in the trash: deleted, and stored under `/trash/`. */
export function restoreDestinationOf(page: { path: string; status: string | null }): { ok: true; toPath: string } | { ok: false } {
  if (page.status !== STATUS_DELETED || !page.path.startsWith('/trash/')) return { ok: false };
  return { ok: true, toPath: revertDeletedPageName(page.path) };
}

const MAX_TARGETS = 4096;
const PATH_BATCH = 500;
/** How many Pages the plan reads at once, evidence and destination occupants alike. */
const PAGE_UNIT = 100;
const TOKEN_DOMAIN = 'crowi-hierarchy-preview-v1';
const TOKEN_PREFIX = 'v1.';

// ---------------------------------------------------------------------------------------------
// Reading Pages
// ---------------------------------------------------------------------------------------------

export async function readEvidence(crowi: Crowi, pageId: Types.ObjectId): Promise<PageVersionEvidence | null | 'malformed'> {
  try {
    return await loadRawPageVersionEvidence(crowi, pageId);
  } catch (err) {
    if (err instanceof PageEvidenceMalformedError) return 'malformed';
    throw err;
  }
}

/** {@link readEvidence} for many Pages, {@link PAGE_UNIT} to a read, answered in the order asked. */
async function readEvidenceMany(crowi: Crowi, ids: readonly Types.ObjectId[]): Promise<(PageVersionEvidence | null | 'malformed')[]> {
  const out: (PageVersionEvidence | null | 'malformed')[] = [];
  for (let i = 0; i < ids.length; i += PAGE_UNIT) {
    const unit = ids.slice(i, i + PAGE_UNIT);
    const entries = await loadRawPageVersionEvidenceMany(crowi, unit);
    for (const id of unit) {
      const entry = entries.get(String(id));
      out.push(entry?.kind === 'evidence' ? entry.evidence : entry?.kind === 'malformed' ? 'malformed' : null);
    }
  }
  return out;
}

export const hexOrNull = (id: Types.ObjectId | null | undefined): string | null => (id ? objectIdHex(id) : null);

function planPage(evidence: PageVersionEvidence, toPath: string, pageClass: MovePlanPageClass, anchorHead: PolicySnapshotHead | null): MovePlanPage {
  const generation = evidence.raw.accessGeneration;
  return {
    pageId: evidence.pageId,
    path: evidence.path,
    toPath,
    status: nullOrValue(evidence.raw.status),
    revision: hexOrNull(evidence.revision),
    generation: generation.present && typeof generation.value === 'number' ? generation.value : 0,
    pointer: hexOrNull(evidence.effectiveAccessPolicyId),
    class: pageClass,
    anchor: anchorHead !== null,
    anchorRevision: anchorHead?.headRevision ?? null,
    readable: false,
  };
}

/** Where a moved Page lands: the root's own destination, or the same relative place under the new base. */
export function mapMovedPath(path: string, plan: Pick<MovePlan, 'rootFrom' | 'rootTo' | 'fromBase' | 'toBase'>): string {
  if (path === plan.rootFrom) return plan.rootTo;
  if (path === plan.fromBase) return plan.toBase;
  return path.startsWith(`${plan.fromBase}/`) ? `${plan.toBase}${path.slice(plan.fromBase.length)}` : path;
}

/** Whether the remainder rule re-points a Page left at the source: it points at the moved anchor and leaves its region. */
export function isRemainderOf(path: string, pointer: string | null, plan: Pick<MovePlan, 'rootFrom' | 'rule'>): boolean {
  const { rule } = plan;
  if (!rule.remainderFrom || !rule.remainderTo || pointer !== rule.remainderFrom || !isWithinSegment(path, plan.rootFrom)) return false;
  return !(rule.remainderKeptWithin !== null && isWithinSegment(path, rule.remainderKeptWithin));
}

/** The digest of a target set as it reads now. The same list read back from markers (their source) gives the same digest. */
export function digestTargets(pages: readonly Pick<MovePlanPage, 'pageId' | 'path' | 'status' | 'revision' | 'generation' | 'pointer' | 'class'>[]): string {
  const rows = [...pages]
    .map((page) => [objectIdHex(page.pageId), page.class, page.path, page.status, page.revision, page.generation, page.pointer])
    .sort((a, b) => (String(a[0]) < String(b[0]) ? -1 : String(a[0]) > String(b[0]) ? 1 : 0));
  return createHmac('sha256', TOKEN_DOMAIN).update(canonicalJson(rows)).digest('hex');
}

// ---------------------------------------------------------------------------------------------
// The token
// ---------------------------------------------------------------------------------------------

/**
 * M-6: `v1.<base64url HMAC-SHA256>` over the canonical JSON of the request (normalised, without token or
 * confirmations) and of everything the plan rests on. No payload, no expiry, nothing stored: an execute recomputes
 * the plan and compares.
 */
function signPlan(plan: Omit<MovePlan, 'previewToken' | 'confirmation'>, actorId: Types.ObjectId, heads: Record<string, string | null>): string {
  const input = canonicalJson({
    domain: TOKEN_DOMAIN,
    actor: objectIdHex(actorId),
    command: plan.command,
    source: plan.rootPageId ? { pageId: objectIdHex(plan.rootPageId) } : { path: plan.rootFrom },
    destination: plan.rootTo,
    includeDescendants: plan.includeDescendants,
    createRedirect: plan.createRedirect,
    strategy: plan.strategy,
    heads,
    targets: plan.targetsDigest,
    occupant: plan.occupant
      ? { id: objectIdHex(plan.occupant.pageId), path: plan.occupant.path, redirectTo: plan.occupant.redirectTo, generation: plan.occupant.generation }
      : null,
    replacedStubs: plan.replacedStubs
      .map((stub) => ({ id: objectIdHex(stub.pageId), path: stub.path, redirectTo: stub.redirectTo, generation: stub.generation }))
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
    retained: plan.publish ? { policyId: hexOrNull(plan.publish.retainedPolicyId), head: plan.publish.expectedHeadRevision } : null,
    rule: plan.rule,
  });
  return `${TOKEN_PREFIX}${createHmac('sha256', resolveSignedTokenSecret()).update(input).digest('base64url')}`;
}

/** Constant-time comparison of a sent token with the one the current plan produces. */
export function verifyMovePreviewToken(plan: Pick<MovePlan, 'previewToken'>, token: string | undefined | null): boolean {
  if (!plan.previewToken || typeof token !== 'string' || !token.startsWith(TOKEN_PREFIX)) return false;
  const a = Buffer.from(plan.previewToken);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

// ---------------------------------------------------------------------------------------------
// Execute confirmation (E-7 order: strategy, token, scope confirmation, destructive confirmation)
// ---------------------------------------------------------------------------------------------

export interface MoveExecuteConfirmation {
  strategy: MoveStrategy | null;
  previewToken?: string;
  scopeConfirmationDigest?: string;
  confirmDestructive?: boolean;
  confirmationDigest?: string;
  confirmationReason?: DestructiveReason;
}

export type MoveConfirmationRefusal =
  | { code: 'POLICY_CHOICE_REQUIRED' }
  | { code: 'PREVIEW_STALE' }
  | { code: 'HIERARCHY_CONFIRMATION_REQUIRED'; digest: string }
  | { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED'; digest: string; reason: DestructiveReason };

/** A model execute's checks after authorization and integrity. Legacy authority checks none of this. */
export function checkMoveConfirmation(plan: MovePlan, input: MoveExecuteConfirmation): MoveConfirmationRefusal | null {
  if (plan.mode === 'legacy') return null;
  if (plan.allowedStrategies.length > 0) {
    const chosen = plan.allowedStrategies.find((entry) => entry.strategy === input.strategy);
    if (!chosen || !chosen.allowed) return { code: 'POLICY_CHOICE_REQUIRED' };
  }
  if (!verifyMovePreviewToken(plan, input.previewToken)) return { code: 'PREVIEW_STALE' };
  const scope = plan.confirmation.scopeEffect;
  if (scope && input.scopeConfirmationDigest !== scope.digest) return { code: 'HIERARCHY_CONFIRMATION_REQUIRED', digest: scope.digest };
  const destructive = plan.confirmation.destructive;
  if (
    destructive &&
    (input.confirmDestructive !== true || input.confirmationDigest !== destructive.digest || input.confirmationReason !== destructive.reason)
  ) {
    return { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', digest: destructive.digest, reason: destructive.reason };
  }
  return null;
}

/** The wire preview of a plan. */
export function toMovePreview(plan: MovePlan): MovePreview {
  return {
    mode: plan.mode,
    sameScope: plan.sameScope,
    visiblePageCount: plan.visiblePageCount,
    visibleAnchorCount: plan.visibleAnchorCount,
    canExecute: plan.canExecute,
    allowedStrategies: plan.allowedStrategies,
    previewToken: plan.previewToken,
    effects: plan.effects,
    confirmation: plan.confirmation,
  };
}

// ---------------------------------------------------------------------------------------------
// The busy check a preview and a new execute share
// ---------------------------------------------------------------------------------------------

/** Whether another topology holds the gate or a pending one overlaps the source or the destination. Read-only. */
export async function isHierarchyBusy(crowi: Crowi, paths: readonly string[]): Promise<boolean> {
  if ((await readPointerOperationGate(crowi)).operationId) return true;
  return paths.length > 0 && (await findOverlappingPendingTopology(crowi, paths)) !== null;
}

// ---------------------------------------------------------------------------------------------
// Building the plan
// ---------------------------------------------------------------------------------------------

type PageModel = ReturnType<Crowi['model']>;

interface Root {
  evidence: PageVersionEvidence;
  page: PageDocument;
}

/** READ then MANAGE on the root, with the lifecycle a trash or a restore needs. Legacy keeps its 404 for both. */
export async function authorizeRoot(
  crowi: Crowi,
  evidence: PageVersionEvidence,
  actorId: Types.ObjectId,
  mode: 'legacy' | 'model',
): Promise<HierarchyRefusal | null> {
  const snapshot = snapshotOfEvidence(evidence);
  const read = await authorizePageMutation(crowi, snapshot, actorId, 'read', { lifecycle: 'any' });
  if (read !== 'allow') return { status: 404 };
  const manage = await authorizePageMutation(crowi, snapshot, actorId, 'manage', { lifecycle: 'any' });
  if (manage === 'allow') return null;
  return mode === 'model' && manage === 'deny-forbidden' ? { status: 403 } : { status: 404 };
}

async function loadRoot(
  crowi: Crowi,
  request: MovePlanRequest,
  mode: 'legacy' | 'model',
): Promise<{ ok: true; root: Root } | { ok: false; refusal: HierarchyRefusal }> {
  const Page = crowi.model('Page');
  const pageId = request.pageId as Types.ObjectId;
  const evidence = await readEvidence(crowi, pageId);
  if (!evidence || evidence === 'malformed' || evidence.redirectTo !== null) return { ok: false, refusal: { status: 404 } };
  // A Page another authorization operation holds is hidden from a new request: its detail is not this caller's to see.
  if (evidence.accessPolicyTransition) return { ok: false, refusal: { status: 404 } };
  const denied = await authorizeRoot(crowi, evidence, request.actor._id, mode);
  if (denied) return { ok: false, refusal: denied };
  // A Page mid history move answers what it always has: another operation is moving it.
  if (evidence.historyTransition || isTransitionalPageStatus(nullOrValue(evidence.raw.status))) {
    return { ok: false, refusal: { status: 409, code: 'PAGE_TRANSITION_IN_PROGRESS' } };
  }
  const page = (await Page.findById(pageId).exec()) as PageDocument | null;
  if (!page) return { ok: false, refusal: { status: 404 } };
  return { ok: true, root: { evidence, page } };
}

type ScopeResult = { ok: true; anchor: ResolvedAnchor; edit: Decision; read: Decision } | { ok: false; refusal: HierarchyRefusal };

/** The scope a path is governed by, with the caller's level on it. */
export async function resolveScope(crowi: Crowi, path: string, actorId: Types.ObjectId, ignore: readonly Types.ObjectId[]): Promise<ScopeResult> {
  const resolved = await resolveNearestAnchor(crowi, path, { ignoreAnchorPageIds: ignore.map(objectIdHex) });
  if (resolved.kind !== 'ok') return { ok: false, refusal: { status: 409, code: 'POLICY_UNUSABLE' } };
  return decideScope(crowi, resolved.anchor, actorId);
}

/** The caller's level on an already resolved scope. */
async function decideScope(crowi: Crowi, anchor: ResolvedAnchor, actorId: Types.ObjectId): Promise<ScopeResult> {
  const bindings = await readVerifiedBindings(crowi, anchor.policy);
  if (!bindings) return { ok: false, refusal: { status: 409, code: 'POLICY_UNUSABLE' } };
  const service = getPageAuthorizationService(crowi);
  const context = await service.resolveAccessContext(actorId, { kind: 'page', pageIds: [] });
  if (context.kind === 'unstable') throw new AuthorizationUnstableError();
  if (context.kind !== 'ok') return { ok: true, anchor, edit: 'deny-hidden', read: 'deny-hidden' };
  const read = await service.decidePolicyLevel(bindings, context.context, 'read');
  const edit = await service.decidePolicyLevel(bindings, context.context, 'edit');
  return { ok: true, anchor, edit, read };
}

// ---------------------------------------------------------------------------------------------
// Where a subtree move lands
// ---------------------------------------------------------------------------------------------

/** The paths named here are computed from the moved Pages, never from a Page that stays. */
const landingScopeRefusal = (paths: readonly string[]): HierarchyRefusal =>
  badRequestRefusal(
    'PAGE_RENAME_TREE_FAILED',
    'Some pages would land in an area that has its own access policy. Move them separately.',
    paths.map((path) => ({ path, reasons: ['DESTINATION_SCOPE_DIFFERS'] })),
  );

/**
 * Every moved Page takes the destination root's scope (or keeps its own), so none may land where a Page that stays
 * gives the path another scope. A caller who cannot read that area learns no path.
 */
async function checkLandingScopes(
  crowi: Crowi,
  input: { actorId: Types.ObjectId; rootTo: string; destination: ResolvedAnchor; goneHex: ReadonlySet<string>; landings: readonly string[] },
): Promise<HierarchyRefusal | null> {
  const destinationAnchor = hexOrNull(input.destination.anchorPageId);
  const foreign = (await nestedAnchors(crowi, input.rootTo, null)).filter((anchor) => {
    const hex = objectIdHex(anchor._id);
    return !input.goneHex.has(hex) && hex !== destinationAnchor;
  });
  if (foreign.length === 0) return null;

  const ignoreAnchorPageIds = [...input.goneHex];
  const readableScopes = new Set<string>();
  const crossing: string[] = [];
  for (const landing of input.landings) {
    if (!foreign.some((anchor) => isWithinSegment(landing, anchor.path))) continue;
    const resolved = await resolveNearestAnchor(crowi, landing, { ignoreAnchorPageIds });
    if (resolved.kind !== 'ok') return { status: 409, code: 'POLICY_UNUSABLE' };
    if (resolved.anchor.policy._id.equals(input.destination.policy._id)) continue;
    const scopeKey = objectIdHex(resolved.anchor.policy._id);
    if (!readableScopes.has(scopeKey)) {
      const scope = await decideScope(crowi, resolved.anchor, input.actorId);
      if (!scope.ok) return scope.refusal;
      if (scope.read !== 'allow') return { status: 404 };
      readableScopes.add(scopeKey);
    }
    crossing.push(landing);
  }
  return crossing.length > 0 ? landingScopeRefusal(crossing) : null;
}

/** How many real Pages these ids name now, or null when the caller cannot read every one of them. */
async function countReadable(crowi: Crowi, actorId: Types.ObjectId, pageIds: readonly Types.ObjectId[]): Promise<number | null> {
  const snapshots: ReturnType<typeof snapshotOfEvidence>[] = [];
  for (const id of pageIds) {
    const evidence = await readEvidence(crowi, id);
    if (evidence === 'malformed') return null;
    if (!evidence || evidence.redirectTo !== null) continue;
    snapshots.push(snapshotOfEvidence(evidence));
  }
  if (snapshots.length === 0) return 0;
  const decisions = await authorizePagesRead(crowi, snapshots, actorId, 'read', { lifecycle: 'any' });
  return [...decisions.values()].every((decision) => decision === 'allow') ? snapshots.length : null;
}

/**
 * A moved anchor that keeps its own policy would govern what already lies below its landing, while those Pages keep
 * pointing at the destination's scope. Such a landing is refused.
 */
async function checkMovedAnchorRegions(
  crowi: Crowi,
  input: { actorId: Types.ObjectId; goneHex: ReadonlySet<string>; landings: readonly string[] },
): Promise<HierarchyRefusal | null> {
  const occupied: string[] = [];
  for (const landing of input.landings) {
    // A moving anchor leaves, so only the ones that stay keep their subtree out of this region.
    const staying = (await nestedAnchors(crowi, landing, null)).filter((anchor) => !input.goneHex.has(objectIdHex(anchor._id)));
    let found = 0;
    let after: Types.ObjectId | null = null;
    for (;;) {
      const batch = await scanRegion(crowi, { rootPath: landing, excludeNestedAnchors: true, nestedAnchors: staying, after });
      const ids = batch.members.filter((member) => member.kind === 'page' && !input.goneHex.has(objectIdHex(member._id))).map((member) => member._id);
      const readable = await countReadable(crowi, input.actorId, ids);
      if (readable === null) return { status: 404 };
      found += readable;
      if (!batch.next) break;
      after = batch.next;
    }
    if (found > 0) occupied.push(landing);
  }
  return occupied.length > 0 ? landingScopeRefusal(occupied) : null;
}

/**
 * The model occupancy rule of a subtree move: a real Page at a landing refuses it. A moved Page's own path is the
 * caller's to see; a Page that stays is named only when the caller can read every such Page.
 */
async function checkLandingOccupants(
  crowi: Crowi,
  input: { actorId: Types.ObjectId; moverHex: ReadonlySet<string>; movingHex: ReadonlySet<string>; landings: readonly string[] },
): Promise<HierarchyRefusal | null> {
  const found: { _id: Types.ObjectId; path: string }[] = [];
  for (let i = 0; i < input.landings.length; i += PATH_BATCH) {
    const batch = await crowi
      .model('Page')
      .collection.find(
        { path: { $in: input.landings.slice(i, i + PATH_BATCH) }, redirectTo: null },
        { projection: { _id: 1, path: 1 }, readPreference: 'primary' },
      )
      .toArray();
    found.push(...(batch as unknown as { _id: Types.ObjectId; path: string }[]));
  }
  // A Page a batch moves elsewhere no longer occupies its path.
  const rows = found.filter((row) => !input.movingHex.has(objectIdHex(row._id)));
  if (rows.length === 0) return null;
  const staying = rows.filter((row) => !input.moverHex.has(objectIdHex(row._id))).map((row) => row._id);
  if ((await countReadable(crowi, input.actorId, staying)) === null) return { status: 404 };
  const occupiedPaths = new Set(rows.map((row) => row.path));
  return badRequestRefusal(
    'PAGE_RENAME_TREE_FAILED',
    TREE_DESTINATION_MESSAGE,
    input.landings.filter((path) => occupiedPaths.has(path)).map((path) => ({ path, reasons: ['rename_tree.error.already_exists'] })),
  );
}

/** Every real Page of a segment region with a pointer equal to `pointer`, other than the excluded ones, in pages of 100. */
async function scanPointerMembers(
  crowi: Crowi,
  input: { rootPath: string; rootPageId: Types.ObjectId | null; pointer: string; exclude: ReadonlySet<string>; excludeRoot: boolean },
): Promise<RegionMember[] | 'too-many'> {
  const out: RegionMember[] = [];
  let after: Types.ObjectId | null = null;
  for (;;) {
    const batch = await scanRegion(crowi, { rootPath: input.rootPath, rootPageId: input.rootPageId, excludeNestedAnchors: true, after });
    for (const member of batch.members) {
      if (member.kind !== 'page') continue;
      const hex = objectIdHex(member._id);
      if (input.exclude.has(hex)) continue;
      if (input.excludeRoot && input.rootPageId && member._id.equals(input.rootPageId)) continue;
      if (member.effectiveAccessPolicyId && objectIdHex(member.effectiveAccessPolicyId) === input.pointer) out.push(member);
      if (out.length > MAX_TARGETS) return 'too-many';
    }
    if (!batch.next) return out;
    after = batch.next;
  }
}

/**
 * Every real Page of a segment region (nested anchors included), in pages of 100. Prepared creations are not members.
 * `truncate` answers the first MAX_TARGETS ids instead of `too-many`.
 */
export async function scanAllMembers(crowi: Crowi, rootPath: string, opts?: { truncate?: false }): Promise<Types.ObjectId[] | 'too-many'>;
export async function scanAllMembers(crowi: Crowi, rootPath: string, opts: { truncate: true }): Promise<Types.ObjectId[]>;
export async function scanAllMembers(crowi: Crowi, rootPath: string, opts: { truncate?: boolean } = {}): Promise<Types.ObjectId[] | 'too-many'> {
  const out: Types.ObjectId[] = [];
  let after: Types.ObjectId | null = null;
  for (;;) {
    const batch = await scanRegion(crowi, { rootPath, after });
    for (const member of batch.members) {
      if (member.kind === 'page') out.push(member._id);
      if (out.length > MAX_TARGETS) return opts.truncate ? out : 'too-many';
    }
    if (!batch.next) return out;
    after = batch.next;
  }
}

/** The occupant of a destination path: none, a redirect stub, or a real Page. */
async function readOccupant(crowi: Crowi, path: string, excludeId: Types.ObjectId | null): Promise<PageDocument | null> {
  const Page = crowi.model('Page');
  const filter: Record<string, unknown> = { path };
  if (excludeId) filter._id = { $ne: excludeId };
  return (await Page.findOne(filter).read('primary').exec()) as PageDocument | null;
}

/**
 * Validate a rename or subtree destination the way the execute always has (HEAD): a creatable, renamable name, no
 * portal twin, and an occupant only the caller may replace. Under model authority a real occupant is refused and a
 * hidden one is not found; a stub is replaceable with MANAGE on its own policy.
 */
async function checkRenameDestination(
  crowi: Crowi,
  input: { mode: 'legacy' | 'model'; actor: UserDocument; root: Root; newPath: string; movingHex: ReadonlySet<string> },
): Promise<{ ok: true; occupant: MovePlan['occupant'] } | { ok: false; refusal: HierarchyRefusal }> {
  const Page = crowi.model('Page') as PageModel & {
    findExistingTwin(path: string, opts: { excludeId: unknown }): Promise<PageDocument | null>;
  };
  const twin = await Page.findExistingTwin(input.newPath, { excludeId: input.root.page._id });
  if (twin && !input.movingHex.has(objectIdHex(twin._id))) {
    return {
      ok: false,
      refusal: {
        status: 400,
        body: {
          error: {
            code: 'PAGE_TWIN_EXISTS',
            message: `A page with the opposite trailing slash already exists at ${twin.path}. Portalize it instead.`,
          },
        },
      },
    };
  }
  const occupant = await readOccupant(crowi, input.newPath, input.root.page._id);
  if (!occupant || input.movingHex.has(objectIdHex(occupant._id))) return { ok: true, occupant: null };
  if (input.mode === 'legacy') {
    if (!occupant.isUnlinkable(input.actor)) {
      return {
        ok: false,
        refusal: { status: 400, body: { error: { code: 'PAGE_EXISTS', message: `Cannot rename to this page name (${input.newPath}). Page exists.` } } },
      };
    }
  } else {
    const evidence = await readEvidence(crowi, occupant._id);
    if (!evidence || evidence === 'malformed') return { ok: false, refusal: { status: 404 } };
    if (evidence.redirectTo === null) {
      const read = await authorizePageMutation(crowi, snapshotOfEvidence(evidence), input.actor._id, 'read', { lifecycle: 'any' });
      if (read !== 'allow') return { ok: false, refusal: { status: 404 } };
      return {
        ok: false,
        refusal: { status: 400, body: { error: { code: 'PAGE_EXISTS', message: `Cannot rename to this page name (${input.newPath}). Page exists.` } } },
      };
    }
    // M-7: replacing a stub needs MANAGE on the stub's own verified policy — never the target's, never the admin flag.
    const head = evidence.effectiveAccessPolicyId ? await readCurrentPolicy(crowi, evidence.effectiveAccessPolicyId) : null;
    if (!head) return { ok: false, refusal: { status: 409, code: 'POLICY_UNUSABLE' } };
    const decided = await authorizeStructuralPolicy(crowi, { actorId: input.actor._id, targets: [{ policy: head }] });
    if (decided.kind === 'unavailable') return { ok: false, refusal: { status: 409, code: 'POLICY_UNUSABLE' } };
    if (decided.kind === 'deny') return { ok: false, refusal: { status: 403 } };
  }
  const evidence = await readEvidence(crowi, occupant._id);
  if (!evidence || evidence === 'malformed' || evidence.redirectTo === null) return { ok: false, refusal: { status: 404 } };
  const generation = evidence.raw.accessGeneration;
  return {
    ok: true,
    occupant: {
      pageId: occupant._id,
      path: occupant.path,
      redirectTo: evidence.redirectTo,
      generation: generation.present && typeof generation.value === 'number' ? generation.value : 0,
      pointer: hexOrNull(evidence.effectiveAccessPolicyId),
    },
  };
}

/**
 * Build the plan of one path operation. Every refusal here is final for the request and writes nothing: hidden,
 * not found or held Pages are 404, a missing MANAGE (model) is 403, the command's own path and occupant rules are
 * its existing 400, and a busy gate or an unusable policy is 409.
 */
export async function buildMovePlan(crowi: Crowi, request: MovePlanRequest): Promise<MovePlanResult> {
  const mode = readRequestAuthority(crowi).mode;
  const Page = crowi.model('Page') as PageModel & {
    normalizePath(path: string): string;
    isCreatableName(path: string): boolean;
    isRenamableName(path: string): boolean;
    isDeletableName(path: string): boolean;
    isNonExistentUserPage(path: string): Promise<boolean>;
    getDeletedPageName(path: string): string;
    checkPagesRenamable(paths: string[], user: UserDocument): Promise<[boolean, Record<string, string[]>]>;
    findListByStartWith(path: string, user: UserDocument, opts: { limit: number }): Promise<PageDocument[]>;
  };
  const actorId = request.actor._id;
  const movingHex: ReadonlySet<string> = new Set((request.movingPageIds ?? []).map(objectIdHex));

  // ---- the root, and the paths the operation moves between ----
  let root: Root | null = null;
  let rootFrom: string;
  let rootTo: string;
  if (request.pageId) {
    const loaded = await loadRoot(crowi, request, mode);
    if (!loaded.ok) return refuse(loaded.refusal);
    root = loaded.root;
    rootFrom = root.page.path;
  } else {
    if (request.command !== 'subtree-rename' || !request.oldPath) return refuse({ status: 404 });
    rootFrom = segmentBase(request.oldPath);
  }
  const rootStatus = root ? nullOrValue(root.evidence.raw.status) : null;

  switch (request.command) {
    case 'rename':
    case 'subtree-rename': {
      const newPath = Page.normalizePath(request.newPath ?? '');
      if (root) {
        // A trashed Page is restored first; renaming it would carry its deleted status out of the trash.
        if (rootStatus === STATUS_DELETED) return refuse({ status: 404 });
        if (!Page.isCreatableName(newPath) || !Page.isRenamableName(newPath) || hasControlCharOrLoneSurrogate(newPath)) {
          return badRequest('PAGE_INVALID_NAME', `Cannot rename to this page name (${newPath})`);
        }
        if (!Page.isRenamableName(rootFrom)) return badRequest('PAGE_INVALID_NAME', `This page cannot be renamed (${rootFrom})`);
        rootTo = newPath;
      } else {
        const newBase = segmentBase(newPath);
        if (newBase === '' || !Page.isCreatableName(newBase) || hasControlCharOrLoneSurrogate(newBase)) {
          return badRequest('PAGE_INVALID_NAME', `Cannot move the subtree to this path (${newPath})`);
        }
        rootTo = newBase;
      }
      break;
    }
    case 'trash': {
      if (!root) return refuse({ status: 404 });
      if (rootStatus === STATUS_DELETED) return refuse({ status: 404 });
      const isNonExistentUserPage = await Page.isNonExistentUserPage(rootFrom);
      if (!Page.isDeletableName(rootFrom) && !isNonExistentUserPage) return badRequest('PAGE_DELETE_FAILED', 'Page is not deletable.');
      rootTo = Page.getDeletedPageName(rootFrom);
      break;
    }
    case 'restore': {
      if (!root) return refuse({ status: 404 });
      const restorable = restoreDestinationOf({ path: rootFrom, status: rootStatus });
      if (!restorable.ok) return refuse({ status: 404 });
      rootTo = restorable.toPath;
      if (await Page.isNonExistentUserPage(rootTo)) return badRequest('PAGE_REVERT_FAILED', 'Cannot revert non existent user page.');
      break;
    }
  }

  const fromBase = segmentBase(rootFrom);
  const toBase = segmentBase(rootTo);
  const includeDescendants = request.command === 'subtree-rename' && (request.pageId === null || request.includeDescendants);
  const createRedirect = request.command === 'trash' ? true : request.command === 'restore' ? false : request.createRedirect;

  // ---- the moved set ----
  const movers: PageVersionEvidence[] = [];
  if (root) movers.push(root.evidence);
  if (includeDescendants) {
    let ids: Types.ObjectId[];
    if (mode === 'legacy') {
      // E-1: the existing viewer set — what the caller can list under the path — and nothing it cannot.
      const descendantRoot = rootFrom.endsWith('/') ? rootFrom : `${rootFrom}/`;
      const selfPaths = new Set([rootFrom, fromBase]);
      const listed = await Page.findListByStartWith(descendantRoot, request.actor, { limit: 0 });
      ids = listed.filter((page) => !selfPaths.has(page.path)).map((page) => page._id as Types.ObjectId);
    } else {
      const all = await scanAllMembers(crowi, rootFrom);
      if (all === 'too-many') return badRequest('PAGE_RENAME_TREE_FAILED', 'Too many pages to move at once.', []);
      ids = all.filter((id) => !root || !id.equals(root.page._id));
    }
    for (const evidence of await readEvidenceMany(crowi, ids)) {
      if (!evidence || evidence === 'malformed' || evidence.redirectTo !== null) continue;
      movers.push(evidence);
    }
    if (movers.length > MAX_TARGETS) return badRequest('PAGE_RENAME_TREE_FAILED', 'Too many pages to move at once.', []);
  }
  if (!root) {
    if (movers.length === 0) {
      if (mode === 'model') return refuse({ status: 404 });
      return badRequest('PAGE_RENAME_TREE_FAILED', 'There are no pages to move under this path.', []);
    }
  }

  // `/` is always public. Under the legacy authority a move or restore keeps each Page's legacy grant, so none that is
  // not public may land there. Under the model authority that grant is inert (and can no longer be changed), and
  // ROOT_PAGE_FOLLOWS_DEFAULT below keeps `/` on the root policy.
  if (mode !== 'model' && movers.some((mover) => landsNonPublicOnTopPage(mapMovedPath(mover.path, { rootFrom, rootTo, fromBase, toBase }), mover.grant))) {
    return badRequest(TOP_PAGE_GRANT_PUBLIC_ONLY_ERROR.code, TOP_PAGE_GRANT_PUBLIC_ONLY_ERROR.message);
  }

  // Under model authority the caller's authority over the move is settled before the destination rules: their
  // refusals list paths, and those may only be paths of Pages the caller is allowed to move.
  let gated: ModelMoveGate | null = null;
  if (mode === 'model') {
    const checked = await authorizeModelMove(crowi, {
      actorId,
      root,
      movers,
      movingPageIds: request.movingPageIds ?? [],
      destinationPath: request.command === 'trash' ? null : rootTo,
    });
    if (!checked.ok) return refuse(checked.refusal);
    gated = checked.gate;
  }

  // ---- the destination rules of the existing command ----
  let occupant: MovePlan['occupant'] = null;
  const replacedStubs: MovePlan['replacedStubs'] = [];
  if (request.command === 'rename' && root && !includeDescendants) {
    const checked = await checkRenameDestination(crowi, { mode, actor: request.actor, root, newPath: rootTo, movingHex });
    if (!checked.ok) return refuse(checked.refusal);
    occupant = checked.occupant;
  } else if (includeDescendants) {
    const map = Object.fromEntries(movers.map((m) => [m.path, mapMovedPath(m.path, { rootFrom, rootTo, fromBase, toBase })]));
    if (root && rootTo.endsWith('/')) map[rootFrom] = rootTo;
    const destinations = Object.values(map);
    const protectedSource = movers.find((m) => !Page.isRenamableName(m.path));
    if (protectedSource) {
      return badRequest('PAGE_RENAME_TREE_FAILED', `This subtree contains a page that cannot be renamed (${protectedSource.path}).`, [
        { path: protectedSource.path, reasons: ['PAGE_INVALID_NAME'] },
      ]);
    }
    // Every landing, not only the root's, must be a name a Page may be moved to (never a user home page).
    const badNames = destinations.flatMap((path) => {
      const reasons = [
        ...(Page.isCreatableName(path) ? [] : ['rename_tree.error.can_not_use_this_name']),
        ...(Page.isRenamableName(path) ? [] : ['PAGE_INVALID_NAME']),
      ];
      return reasons.length > 0 ? [{ path, reasons }] : [];
    });
    if (badNames.length > 0) return badRequest('PAGE_RENAME_TREE_FAILED', TREE_DESTINATION_MESSAGE, badNames);
    const moverIds = new Set(movers.map((mover) => objectIdHex(mover.pageId)));
    if (mode === 'model') {
      const destination = (gated as ModelMoveGate).destination as ScopeDecision;
      const crossing = await checkLandingScopes(crowi, {
        actorId,
        rootTo,
        destination: destination.anchor,
        goneHex: new Set([...moverIds, ...movingHex]),
        landings: destinations,
      });
      if (crossing) return refuse(crossing);
      const occupied = await checkLandingOccupants(crowi, { actorId, moverHex: moverIds, movingHex, landings: destinations });
      if (occupied) return refuse(occupied);
    } else {
      const [hasError, errorsByPath] = await Page.checkPagesRenamable(destinations, request.actor);
      if (hasError) {
        const conflicts = Object.entries(errorsByPath)
          .filter(([, reasons]) => reasons.length > 0)
          .map(([path, reasons]) => ({ path, reasons }));
        return badRequest('PAGE_RENAME_TREE_FAILED', TREE_DESTINATION_MESSAGE, conflicts);
      }
    }
    const stubs: PageDocument[] = [];
    for (let i = 0; i < destinations.length; i += PAGE_UNIT) {
      const unit = destinations.slice(i, i + PAGE_UNIT);
      const found = (await crowi
        .model('Page')
        .find({ path: { $in: unit } })
        .read('primary')
        .exec()) as PageDocument[];
      const byPath = new Map(found.map((page) => [page.path, page]));
      for (const destination of unit) {
        const occupant = byPath.get(destination);
        if (!occupant || occupant.redirectTo == null) continue;
        const hex = objectIdHex(occupant._id);
        if (!moverIds.has(hex) && !movingHex.has(hex)) stubs.push(occupant);
      }
    }
    const stubEvidence = await readEvidenceMany(
      crowi,
      stubs.map((stub) => stub._id),
    );
    for (const [index, stub] of stubs.entries()) {
      const evidence = stubEvidence[index];
      if (!evidence || evidence === 'malformed' || evidence.redirectTo === null) continue;
      const generation = evidence.raw.accessGeneration;
      replacedStubs.push({
        pageId: stub._id,
        path: stub.path,
        redirectTo: evidence.redirectTo,
        generation: generation.present && typeof generation.value === 'number' ? generation.value : 0,
        pointer: hexOrNull(evidence.effectiveAccessPolicyId),
      });
    }
  } else if (request.command === 'restore' && root) {
    const found = await readOccupant(crowi, rootTo, root.page._id);
    if (found) {
      // Only the stub this Page's own trash left behind may be replaced; anything else is not this request's to remove.
      if (found.redirectTo !== rootFrom) {
        return badRequest('PAGE_REVERT_FAILED', 'The new page of to revert is exists and the redirect path of the page is not the deleted page.');
      }
      const evidence = await readEvidence(crowi, found._id);
      if (!evidence || evidence === 'malformed' || evidence.redirectTo === null) return refuse({ status: 404 });
      const generation = evidence.raw.accessGeneration;
      occupant = {
        pageId: found._id,
        path: found.path,
        redirectTo: evidence.redirectTo,
        generation: generation.present && typeof generation.value === 'number' ? generation.value : 0,
        pointer: hexOrNull(evidence.effectiveAccessPolicyId),
      };
    }
  }

  // ---- legacy: the existing set and ACL, every changed Page ending with no pointer ----
  if (mode === 'legacy') {
    if (includeDescendants) {
      for (const mover of movers) {
        if (root && mover.pageId.equals(root.page._id)) continue;
        if (mover.accessPolicyTransition || mover.historyTransition) continue;
        const manage = await authorizePageMutation(crowi, snapshotOfEvidence(mover), actorId, 'manage', { lifecycle: 'any' });
        if (manage !== 'allow') {
          return badRequest('PAGE_RENAME_TREE_FAILED', 'Some pages cannot be moved by you.', [{ path: mover.path, reasons: ['PAGE_NOT_GRANTED'] }]);
        }
      }
    }
    const pages = movers.map((evidence) => {
      const page = planPage(evidence, mapMovedPath(evidence.path, { rootFrom, rootTo, fromBase, toBase }), 'mover', null);
      return { ...page, readable: true };
    });
    const base: Omit<MovePlan, 'previewToken' | 'confirmation'> = {
      mode,
      command: request.command,
      rootPageId: root?.page._id ?? null,
      rootFrom,
      rootTo,
      fromBase,
      toBase,
      includeDescendants,
      createRedirect,
      strategy: null,
      sameScope: true,
      pages,
      occupant,
      replacedStubs,
      rule: { movedTarget: null, remainderFrom: null, remainderTo: null, remainderKeptWithin: null, absorptionFrom: null, absorptionTo: null },
      movedTargetRevision: null,
      publish: null,
      allowedStrategies: [],
      effects: [],
      visiblePageCount: pages.length,
      visibleAnchorCount: 0,
      canExecute: true,
      targetsDigest: digestTargets(pages),
    };
    return { ok: true, plan: { ...base, previewToken: null, confirmation: {} } };
  }

  return buildModelPlan(crowi, {
    request,
    gate: gated as ModelMoveGate,
    root,
    movers,
    rootFrom,
    rootTo,
    fromBase,
    toBase,
    includeDescendants,
    createRedirect,
    occupant,
    replacedStubs,
  });
}

type ModelMoveGate = { destination: ScopeDecision | null };
type ScopeDecision = Extract<ScopeResult, { ok: true }>;

/**
 * The model gates of a move, in their order: M-2's READ on a folder named by path, every mover held or without a
 * pointer, the destination scope's READ and EDIT, and MANAGE over every mover's current policy. The MANAGE over what
 * the rule re-points (M-3) still runs once the plan is built.
 */
async function authorizeModelMove(
  crowi: Crowi,
  input: {
    actorId: Types.ObjectId;
    root: Root | null;
    movers: readonly PageVersionEvidence[];
    movingPageIds: readonly Types.ObjectId[];
    destinationPath: string | null;
  },
): Promise<{ ok: true; gate: ModelMoveGate } | { ok: false; refusal: HierarchyRefusal }> {
  const { actorId, root, movers } = input;
  // M-2: a folder named by path with no Page of its own is the caller's to move only if some member is readable to
  // them; otherwise it answers as hidden, before any other refusal can say something is there.
  if (!root) {
    const decisions = await authorizePagesRead(
      crowi,
      movers.map((mover) => snapshotOfEvidence(mover)),
      actorId,
      'read',
      { lifecycle: 'any' },
    );
    if (![...decisions.values()].includes('allow')) return { ok: false, refusal: { status: 404 } };
  }

  // A mover held by another operation, or one whose pointer is missing, cannot be planned: the region needs repair.
  for (const mover of movers) {
    if (mover.accessPolicyTransition || mover.historyTransition) return { ok: false, refusal: { status: 409, code: 'PAGE_TRANSITION_IN_PROGRESS' } };
    if (!mover.effectiveAccessPolicyId) return { ok: false, refusal: { status: 409, code: 'POLICY_UNUSABLE' } };
  }

  let destination: ScopeDecision | null = null;
  if (input.destinationPath !== null) {
    const resolved = await resolveScope(crowi, input.destinationPath, actorId, [...movers.map((mover) => mover.pageId), ...input.movingPageIds]);
    if (!resolved.ok) return { ok: false, refusal: resolved.refusal };
    // The destination scope must be readable and editable to the caller.
    if (resolved.read !== 'allow') return { ok: false, refusal: { status: 404 } };
    if (resolved.edit !== 'allow') return { ok: false, refusal: { status: 403 } };
    destination = resolved;
  }

  const heads = new Map<string, PolicySnapshotHead>();
  for (const mover of movers) {
    const hex = objectIdHex(mover.effectiveAccessPolicyId as Types.ObjectId);
    if (heads.has(hex)) continue;
    const head = await readCurrentPolicy(crowi, mover.effectiveAccessPolicyId as Types.ObjectId);
    if (!head) return { ok: false, refusal: { status: 409, code: 'POLICY_UNUSABLE' } };
    heads.set(hex, head);
  }
  const decided = await authorizeStructuralPolicy(crowi, { actorId, targets: [...heads.values()].map((policy) => ({ policy })) });
  if (decided.kind === 'unavailable') return { ok: false, refusal: { status: 409, code: 'POLICY_UNUSABLE' } };
  if (decided.kind === 'deny') return { ok: false, refusal: { status: 403 } };
  return { ok: true, gate: { destination } };
}

async function buildModelPlan(
  crowi: Crowi,
  input: {
    request: MovePlanRequest;
    gate: ModelMoveGate;
    root: Root | null;
    movers: PageVersionEvidence[];
    rootFrom: string;
    rootTo: string;
    fromBase: string;
    toBase: string;
    includeDescendants: boolean;
    createRedirect: boolean;
    occupant: MovePlan['occupant'];
    replacedStubs: MovePlan['replacedStubs'];
  },
): Promise<MovePlanResult> {
  const { request, root, movers, rootFrom, rootTo, fromBase, toBase } = input;
  const actorId = request.actor._id;
  const command = request.command;
  const moverHex = new Set(movers.map((m) => objectIdHex(m.pageId)));
  const goneHex = new Set([...moverHex, ...(request.movingPageIds ?? []).map(objectIdHex)]);

  // ---- the root's own anchor, and the parent scopes on both sides ----
  let rootAnchor: PolicySnapshotHead | null = null;
  if (root) {
    try {
      rootAnchor = await readOwnAnchorPolicy(crowi, { _id: root.page._id, effectiveAccessPolicyId: root.evidence.effectiveAccessPolicyId });
    } catch (err) {
      if (err instanceof SnapshotIntegrityError) return refuse({ status: 409, code: 'POLICY_UNUSABLE' });
      throw err;
    }
  }
  const source = await resolveScope(crowi, rootFrom, actorId, root ? [root.page._id] : []);
  if (!source.ok) return refuse(source.refusal);
  const destinationPath = command === 'trash' ? null : rootTo;
  const sourceParent = source.anchor.policy;
  const destinationParent = input.gate.destination ? input.gate.destination.anchor.policy : null;
  const sameScope = destinationParent === null || sourceParent._id.equals(destinationParent._id);

  // ---- strategies ----
  const isMove = command === 'rename' || command === 'subtree-rename';
  const allowedStrategies: MovePreview['allowedStrategies'] =
    isMove && !sameScope
      ? [
          { strategy: 'adopt-destination', allowed: true, reason: null },
          { strategy: 'keep-original', allowed: root !== null, reason: root ? null : 'root-page-required' },
        ]
      : [];
  const strategy = allowedStrategies.length > 0 ? request.strategy : null;
  const strategyAllowed = allowedStrategies.length === 0 || allowedStrategies.some((entry) => entry.strategy === strategy && entry.allowed);

  // ---- the rule ----
  const rootAnchorHex = rootAnchor ? objectIdHex(rootAnchor._id) : null;
  const rule: MovePlanRule = { movedTarget: null, remainderFrom: null, remainderTo: null, remainderKeptWithin: null, absorptionFrom: null, absorptionTo: null };
  let publish: MovePlanPublish | null = null;
  let rootFinal: string | null = rootAnchorHex;
  if (command === 'trash') {
    // L-1: the trashed Page keeps its pointer; what it governed at the source falls back to the source parent.
    if (rootAnchorHex) {
      rule.remainderFrom = rootAnchorHex;
      rule.remainderTo = objectIdHex(sourceParent._id);
    }
  } else if (command === 'restore') {
    const parentHex = objectIdHex((destinationParent as PolicySnapshotHead)._id);
    if (rootAnchorHex) {
      rule.absorptionFrom = parentHex;
      rule.absorptionTo = rootAnchorHex;
    } else {
      rule.movedTarget = parentHex;
    }
  } else if (sameScope || strategyAllowed) {
    const destinationHex = objectIdHex((destinationParent as PolicySnapshotHead)._id);
    if (!input.includeDescendants && rootAnchorHex) {
      rule.remainderFrom = rootAnchorHex;
      rule.remainderTo = objectIdHex(sourceParent._id);
      if (sameScope) rule.remainderKeptWithin = rootTo;
    }
    if (sameScope) {
      if (rootAnchorHex) {
        rule.absorptionFrom = destinationHex;
        rule.absorptionTo = rootAnchorHex;
      }
    } else if (strategy === 'adopt-destination') {
      rule.movedTarget = destinationHex;
      rootFinal = null;
    } else if (strategy === 'keep-original' && root) {
      if (!rootAnchor) {
        // The root's current effective grants become its own snapshot: a retained page policy is reused, else a new row.
        const effective = root.evidence.effectiveAccessPolicyId ? await readCurrentPolicy(crowi, root.evidence.effectiveAccessPolicyId) : null;
        const bindings = effective ? await readVerifiedBindings(crowi, effective) : null;
        if (!effective || !bindings) return refuse({ status: 409, code: 'POLICY_UNUSABLE' });
        const retained = await readPolicyByScope(crowi, { kind: 'page', anchorPageId: root.page._id });
        // Into a user page's range: the copy the Page keeps gives that range's owner `manage` too. Within one range
        // nobody chose to give it, so a previous owner's Page stays as it was.
        let landingOwner = await resolveUserHomeOwner(crowi, rootTo);
        const within = userHomeNameOf(root.page.path) === userHomeNameOf(rootTo);
        if (landingOwner && within && (await isPreviousOwnersPage(crowi, { pageId: root.page._id, path: rootTo, ownHead: effective, ownerId: landingOwner }))) {
          landingOwner = null;
        }
        const copied = bindings.map((b) => ({ principalType: b.principalType, principalId: b.principalId, level: b.level }));
        publish = {
          retainedPolicyId: retained?._id ?? null,
          expectedHeadRevision: retained?.headRevision ?? null,
          bindings: landingOwner ? withOwnerBinding(copied, objectIdHex(landingOwner)) : copied,
          source: { policyId: effective._id, headRevision: effective.headRevision },
        };
        rootFinal = retained ? objectIdHex(retained._id) : null;
      }
      // A new policy row has no id until the operation is accepted; the accepted intent fills both targets with it.
      rule.movedTarget = rootFinal;
      rule.absorptionFrom = destinationHex;
      rule.absorptionTo = rootFinal;
    }
  }

  // A user page's "follows the default" policy that stays on its Page outside every user page becomes an individual one.
  // In practice the trash of a deleted user's page: a user page can be neither renamed nor, while the user exists, trashed.
  const leaves = (isMove || command === 'trash') && userHomeNameOf(rootTo) === null && strategy !== 'adopt-destination';
  if (rootAnchor && root && isFollowsDefaultHead(rootAnchor) && leaves) {
    const bindings = await readVerifiedBindings(crowi, rootAnchor);
    if (!bindings) return refuse({ status: 409, code: 'POLICY_UNUSABLE' });
    publish = {
      retainedPolicyId: rootAnchor._id,
      expectedHeadRevision: rootAnchor.headRevision,
      bindings: bindings.map((b) => ({ principalType: b.principalType, principalId: b.principalId, level: b.level })),
      source: { policyId: rootAnchor._id, headRevision: rootAnchor.headRevision },
      rewritesOwn: true,
    };
  }

  // A Page moved while keeping its own permissions gives the owner of the range it lands in `manage` too. From outside
  // the range the mover chose that; within it the answer is the one `ensureUserHomeAccess` would reach afterwards.
  if (root && rootAnchor && isMove && strategy !== 'adopt-destination' && !isFollowsDefaultHead(rootAnchor) && userHomeNameOf(rootTo) !== null) {
    const landingOwner = await resolveUserHomeOwner(crowi, rootTo);
    const within = userHomeNameOf(root.page.path) === userHomeNameOf(rootTo);
    if (landingOwner && !(within && (await isPreviousOwnersPage(crowi, { pageId: root.page._id, path: rootTo, ownHead: rootAnchor, ownerId: landingOwner })))) {
      const bindings = await readVerifiedBindings(crowi, rootAnchor);
      if (!bindings) return refuse({ status: 409, code: 'POLICY_UNUSABLE' });
      const ownerHex = objectIdHex(landingOwner);
      if (!bindings.some((b) => b.principalType === 'user' && b.principalId === ownerHex && b.level === 'manage')) {
        publish = {
          retainedPolicyId: rootAnchor._id,
          expectedHeadRevision: rootAnchor.headRevision,
          bindings: withOwnerBinding(
            bindings.map((b) => ({ principalType: b.principalType, principalId: b.principalId, level: b.level })),
            ownerHex,
          ),
          source: { policyId: rootAnchor._id, headRevision: rootAnchor.headRevision },
          rewritesOwn: true,
          replacesOwn: true,
        };
      }
    }
  }

  // ---- the Pages a pointer change reaches outside the moved set ----
  const pages: MovePlanPage[] = [];
  const evidenceOf = new Map<string, PageVersionEvidence>();
  const anchorHeads = new Map<string, PolicySnapshotHead>();
  // One read per policy, however many Pages follow it.
  const policyHeads = new Map<string, PolicySnapshotHead | null>();
  const headOf = async (policyId: Types.ObjectId): Promise<PolicySnapshotHead | null> => {
    const key = objectIdHex(policyId);
    if (!policyHeads.has(key)) policyHeads.set(key, await readCurrentPolicy(crowi, policyId));
    return policyHeads.get(key) ?? null;
  };
  for (const mover of movers) {
    evidenceOf.set(objectIdHex(mover.pageId), mover);
    let anchorHead: PolicySnapshotHead | null = null;
    if (mover.effectiveAccessPolicyId) {
      const head = await headOf(mover.effectiveAccessPolicyId);
      if (!head) return refuse({ status: 409, code: 'POLICY_UNUSABLE' });
      if (head.anchorPageId?.equals(mover.pageId) === true) {
        anchorHead = head;
        anchorHeads.set(objectIdHex(head._id), head);
      }
    }
    pages.push(planPage(mover, mapMovedPath(mover.path, { rootFrom, rootTo, fromBase, toBase }), 'mover', anchorHead));
  }
  // `/` follows the root policy: a Page landing there may not keep (or be given) its own policy, because its region
  // would be the whole wiki. Adopting the destination is the move that stays open.
  for (const page of pages) {
    if (!isTopPagePath(page.toPath)) continue;
    const keepsOwn = page.anchor && (rule.movedTarget ?? page.pointer) === page.pointer;
    const getsOwn = publish !== null && root !== null && page.pageId.equals(root.page._id);
    if (keepsOwn || getsOwn) return refuse({ status: 409, code: 'ROOT_PAGE_FOLLOWS_DEFAULT' });
  }
  // Only a move that stays in its scope keeps inner anchors; either strategy of a cross-scope move removes them, and a
  // cross-scope preview with no strategy chosen yet has an empty rule.
  if (input.includeDescendants && sameScope && rule.movedTarget === null) {
    const refusal = await checkMovedAnchorRegions(crowi, {
      actorId,
      goneHex,
      landings: pages.filter((page) => page.anchor && !(root && page.pageId.equals(root.page._id))).map((page) => page.toPath),
    });
    if (refusal) return refuse(refusal);
  }
  if (rule.remainderFrom && root) {
    const members = await scanPointerMembers(crowi, {
      rootPath: rootFrom,
      rootPageId: root.page._id,
      pointer: rule.remainderFrom,
      exclude: moverHex,
      excludeRoot: true,
    });
    if (members === 'too-many') return badRequest('PAGE_RENAME_TREE_FAILED', 'Too many pages to move at once.', []);
    // Judged by the scanned path: a row that cannot be read still has to be refused here, before it is marked.
    const from = rule.remainderFrom;
    const remaining = members.filter((member) => isRemainderOf(member.path, from, { rootFrom, rule }));
    for (const evidence of await readEvidenceMany(
      crowi,
      remaining.map((member) => member._id),
    )) {
      if (evidence === 'malformed') return refuse({ status: 409, code: 'POLICY_UNUSABLE' });
      if (!evidence) continue;
      if (evidence.accessPolicyTransition || evidence.historyTransition) return refuse({ status: 409, code: 'PAGE_TRANSITION_IN_PROGRESS' });
      evidenceOf.set(objectIdHex(evidence.pageId), evidence);
      pages.push(planPage(evidence, evidence.path, 'remainder', null));
    }
  }
  if (rule.absorptionFrom && destinationPath !== null) {
    const members = await scanPointerMembers(crowi, {
      rootPath: destinationPath,
      rootPageId: null,
      pointer: rule.absorptionFrom,
      exclude: goneHex,
      excludeRoot: false,
    });
    if (members === 'too-many') return badRequest('PAGE_RENAME_TREE_FAILED', 'Too many pages to move at once.', []);
    for (const evidence of await readEvidenceMany(
      crowi,
      members.map((member) => member._id),
    )) {
      if (evidence === 'malformed') return refuse({ status: 409, code: 'POLICY_UNUSABLE' });
      if (!evidence) continue;
      if (evidence.accessPolicyTransition || evidence.historyTransition) return refuse({ status: 409, code: 'PAGE_TRANSITION_IN_PROGRESS' });
      evidenceOf.set(objectIdHex(evidence.pageId), evidence);
      pages.push(planPage(evidence, evidence.path, 'absorption', null));
    }
  }
  if (pages.length > MAX_TARGETS) return badRequest('PAGE_RENAME_TREE_FAILED', 'Too many pages to move at once.', []);

  // ---- M-3: MANAGE over every moved Page's policy, every policy whose pointer this changes and every anchor removed ----
  const finalPointer = (page: MovePlanPage): string | null => {
    if (page.class === 'mover') return rule.movedTarget ?? page.pointer;
    if (page.class === 'remainder') return page.pointer === rule.remainderFrom ? rule.remainderTo : page.pointer;
    return page.pointer === rule.absorptionFrom ? rule.absorptionTo : page.pointer;
  };
  const targets: StructuralTarget[] = [];
  const structural = new Map<string, PolicySnapshotHead>();
  for (const page of pages) {
    if (!page.pointer) continue;
    const changes = page.class === 'mover' || finalPointer(page) !== page.pointer || page.anchor;
    if (!changes || structural.has(page.pointer)) continue;
    const head = await headOf(new Types.ObjectId(page.pointer));
    if (!head) return refuse({ status: 409, code: 'POLICY_UNUSABLE' });
    structural.set(page.pointer, head);
  }
  if (publish?.retainedPolicyId) {
    const retained = await readCurrentPolicy(crowi, publish.retainedPolicyId);
    if (!retained) return refuse({ status: 409, code: 'POLICY_UNUSABLE' });
    structural.set(objectIdHex(retained._id), retained);
  }
  for (const head of structural.values()) targets.push({ policy: head });
  if (input.occupant?.pointer) {
    const head = await readCurrentPolicy(crowi, new Types.ObjectId(input.occupant.pointer));
    if (!head) return refuse({ status: 409, code: 'POLICY_UNUSABLE' });
    targets.push({ policy: head });
  }
  // M-7: each stub a subtree move replaces is replaced on MANAGE over its own policy — never its target's.
  for (const evidence of await readEvidenceMany(
    crowi,
    input.replacedStubs.map((stub) => stub.pageId),
  )) {
    const pointer = evidence && evidence !== 'malformed' ? evidence.effectiveAccessPolicyId : null;
    const head = pointer ? await headOf(pointer) : null;
    if (!head) return refuse({ status: 409, code: 'POLICY_UNUSABLE' });
    targets.push({ policy: head });
  }
  const decided = await authorizeStructuralPolicy(crowi, { actorId, targets });
  if (decided.kind === 'unavailable') return refuse({ status: 409, code: 'POLICY_UNUSABLE' });
  if (decided.kind === 'deny') return refuse({ status: 403 });

  // ---- what the caller may see of it ----
  const readable = await authorizePagesRead(
    crowi,
    pages.map((page) => snapshotOfEvidence(evidenceOf.get(objectIdHex(page.pageId)) as PageVersionEvidence)),
    actorId,
    'read',
    { lifecycle: 'any' },
  );
  for (const page of pages) {
    const decision = readable.get(objectIdHex(page.pageId));
    page.readable = decision === 'allow' || (root !== null && page.pageId.equals(root.page._id));
  }
  // Only Pages the caller can read are counted; a hidden Page contributes no id, path or count.
  const changed = pages.filter((page) => page.class === 'mover' || finalPointer(page) !== page.pointer);
  const count = (predicate: (page: MovePlanPage) => boolean) => changed.filter((page) => page.readable && predicate(page)).length;
  // A policy the move creates has no id until the accept, which makes it every moved Page's target.
  const createsTarget = publish !== null && rule.movedTarget === null && !publish.rewritesOwn;
  const removedAnchors = (page: MovePlanPage) =>
    page.class === 'mover' &&
    page.anchor &&
    (createsTarget || (rule.movedTarget !== null && page.pointer !== rule.movedTarget)) &&
    (!root || !page.pageId.equals(root.page._id) || strategy === 'adopt-destination');
  const effects: MovePreview['effects'] = [
    { kind: 'source-remainder', visiblePageCount: count((page) => page.class === 'remainder') },
    { kind: 'destination-absorption', visiblePageCount: count((page) => page.class === 'absorption') },
    { kind: 'restore-self', visiblePageCount: command === 'restore' ? count((page) => page.class === 'mover') : 0 },
    { kind: 'flatten', visiblePageCount: count(removedAnchors) },
  ];
  const visiblePageCount = changed.filter((page) => page.readable).length;
  const visibleAnchorCount = pages.filter((page) => page.class === 'mover' && page.anchor && page.readable).length;
  const pointerChanges = pages.some((page) => finalPointer(page) !== page.pointer) || publish !== null;

  const base: Omit<MovePlan, 'previewToken' | 'confirmation'> = {
    mode: 'model',
    command,
    rootPageId: root?.page._id ?? null,
    rootFrom,
    rootTo,
    fromBase,
    toBase,
    includeDescendants: input.includeDescendants,
    createRedirect: input.createRedirect,
    strategy,
    sameScope,
    pages,
    occupant: input.occupant,
    replacedStubs: input.replacedStubs,
    rule,
    movedTargetRevision:
      rule.movedTarget && !publish
        ? ([destinationParent, rootAnchor, sourceParent].find((head) => head && objectIdHex(head._id) === rule.movedTarget)?.headRevision ?? null)
        : null,
    publish,
    allowedStrategies,
    effects,
    visiblePageCount,
    visibleAnchorCount,
    canExecute: strategyAllowed,
    targetsDigest: digestTargets(pages),
  };
  const heads: Record<string, string | null> = {
    sourceParent: `${objectIdHex(sourceParent._id)}:${sourceParent.headRevision}`,
    destinationParent: destinationParent ? `${objectIdHex(destinationParent._id)}:${destinationParent.headRevision}` : null,
    rootAnchor: rootAnchor ? `${objectIdHex(rootAnchor._id)}:${rootAnchor.headRevision}` : null,
  };
  for (const [hex, head] of [...anchorHeads.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) heads[`anchor:${hex}`] = head.headRevision;
  // A marked policy decides by the root, so a root change moves what the preview was computed on.
  if ([sourceParent, destinationParent, rootAnchor, ...anchorHeads.values()].some((head) => head && isFollowsDefaultHead(head))) {
    const defaultHead = await readPolicyByScope(crowi, { kind: 'root' });
    heads.default = defaultHead ? `${objectIdHex(defaultHead._id)}:${defaultHead.headRevision}` : null;
  }
  const previewToken = signPlan(base, actorId, heads);

  const confirmation: MovePreview['confirmation'] = {};
  if (pointerChanges) confirmation.scopeEffect = { digest: previewToken };
  if (publish && root) {
    // The same decision the execute's snapshot makes, over the same validated bindings and identity.
    const validated = await validateCopiedBindings(crowi, publish.bindings);
    if (validated.kind === 'ok') {
      const destructive = await destructiveConfirmationFor(crowi, {
        policyId: publish.retainedPolicyId ?? new Types.ObjectId(),
        scope: { kind: 'page', anchorPageId: root.page._id, publisher: 'system' },
        bindings: validated.bindings,
      });
      if (destructive) confirmation.destructive = destructive;
    }
  }
  return { ok: true, plan: { ...base, previewToken, confirmation } };
}

/** M-1: a move preview by Page id or by path. */
export function buildMovePreview(crowi: Crowi, request: Omit<MovePlanRequest, 'command'>): Promise<MovePlanResult> {
  return buildMovePlan(crowi, { ...request, command: request.pageId && !request.includeDescendants ? 'rename' : 'subtree-rename' });
}

/** M-1: a trash preview. */
export function buildTrashPreview(crowi: Crowi, request: { actor: UserDocument; pageId: Types.ObjectId }): Promise<MovePlanResult> {
  return buildMovePlan(crowi, { ...request, command: 'trash', oldPath: null, newPath: null, includeDescendants: false, createRedirect: true, strategy: null });
}

/** M-1: a restore preview: back to the path the Page was trashed from. */
export function buildRestorePreview(crowi: Crowi, request: { actor: UserDocument; pageId: Types.ObjectId }): Promise<MovePlanResult> {
  return buildMovePlan(crowi, {
    ...request,
    command: 'restore',
    oldPath: null,
    newPath: null,
    includeDescendants: false,
    createRedirect: false,
    strategy: null,
  });
}

export type { MovePreview };

/** Guard for a stored rule read back from an intent. */
export function readMovePlanRule(raw: unknown): MovePlanRule | null {
  if (!isRecord(raw)) return null;
  const field = (key: string): string | null | undefined => {
    const value = raw[key];
    if (value === null) return null;
    return typeof value === 'string' && /^[0-9a-f]{24}$/.test(value) ? value : undefined;
  };
  const rule = {
    movedTarget: field('movedTarget'),
    remainderFrom: field('remainderFrom'),
    remainderTo: field('remainderTo'),
    // A stored rule may lack it: no page is kept in place then.
    remainderKeptWithin: raw.remainderKeptWithin == null ? null : typeof raw.remainderKeptWithin === 'string' ? raw.remainderKeptWithin : undefined,
    absorptionFrom: field('absorptionFrom'),
    absorptionTo: field('absorptionTo'),
  };
  return Object.values(rule).some((value) => value === undefined) ? null : (rule as MovePlanRule);
}
