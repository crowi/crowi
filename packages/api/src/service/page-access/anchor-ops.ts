import { randomBytes } from 'node:crypto';
import type { LinkClaimRetirementConfirmation } from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { canonicalJson, isRecord, SnapshotIntegrityError, sha256Hex } from 'src/models/authorization-model-support';
import {
  type AuthorizationOperationDocument,
  readAuthorizationOperationByIdentity,
  readAuthorizationOperationPrimary,
  readRepairCorrelation,
} from 'src/models/authorization-operation';
import {
  type CanonicalPageAccessBinding,
  canonicalizeBindings,
  isLowercaseObjectIdHex,
  type LowercaseObjectIdHex,
  objectIdHex,
} from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { type PolicySnapshotHead, readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { readPointerOperationGate } from 'src/models/pointer-operation-gate';
import { createLogger } from 'src/util/logger';
import { snapshotOfEvidence } from '../page-authorization';
import { loadRawPageVersionEvidence, PageEvidenceMalformedError, type PageVersionEvidence, readRequestAuthority } from '../page-authorization-evaluator';
import { authorizePageMutation } from '../page-authorization-write';
import { runPageEventCommand, toPageHistoryEventSource } from '../page-history/page-event-command';
import { runPlanValidationGate } from './access-change-execution';
import { linkShareOf } from './access-change-impact';
import {
  authorizeStructuralPolicy,
  isTopPagePath,
  listPolicyReferences,
  type ResolvedAnchor,
  ROOT_PAGE_FOLLOWS_DEFAULT,
  readOwnAnchorPolicy,
  readVerifiedBindings,
  resolveNearestAnchor,
  type StructuralTarget,
  scanRegion,
} from './anchor-resolver';
import type { AuthorizationOperationPorts, DurableIntentEvidenceInspector } from './authorization-operation-types';
import {
  type AuthorizationOperationDispatcher,
  type AuthorizationOperationResumer,
  advanceOperationProgress,
  beginAuthorizationOperation,
  consumeFreshStartPermit,
  createDefaultAuthorizationPorts,
  createOperationHandle,
  type DispatchContext,
  type FreshStartPermit,
  failAuthorizationOperationAfterConflict,
  failAuthorizationOperationBeforeStart,
  failAuthorizationOperationInvalidIntent,
  inspectPolicyIntentEvidence,
  isHeldForPerson,
  type OperationHandle,
  parseCommonIntent,
  type RestoreReceipt,
  readPlanContext,
  readPolicyEditIntent,
  renewOperation,
  runPolicyHeadStep,
  type SettleResult,
  settleOperationFromEvidence,
} from './authorization-operations';
import { composeWithDefault, isFollowsDefaultHead } from './default-overlay';
import { linkClaimConfirmationDigestOf, linkClaimRetirementTargetOf, requireLinkClaimRetirementConfirmation } from './link-claim-retirement-confirmation';
import { USER_HOME_COMMAND } from './pointer-commands';
import {
  beginPointerOperation,
  defaultHeadUnmoved,
  findOverlappingPendingTopology,
  type OperationConfirmation,
  type PointerExecution,
  pointerTargetDigest,
  readIntentBindings,
  readIntentConfirmation,
  reconcilePointerOperation,
  resumeExpiredHierarchyHolder,
  snapshotConfirmation,
} from './pointer-operation';
import { createSnapshot, type PageDestructiveReason, type UnvalidatedBinding, validatePageAccessBindings, validateUserHomeBindings } from './policy-bindings';
import { accessPolicyChangedEvent } from './policy-history-sides';
import { isPreviousOwnersPage, isUserHomePagePath, resolveUserHomeOwner, withOwnerBinding } from './user-home-access';

export { readPreparedPolicySnapshotRef as readPreparedPagePolicySnapshot } from './pointer-operation';

/**
 * The page policy commands leaf 7's routes call (P): set a Page's own policy (install it, reinstall a retained
 * one, or replace its bindings) and remove it. Every request is identified by actor, command and idempotency key
 * first: a request that already has an operation is answered from it — replayed or resumed — and is never judged
 * again against state that moved since. Only a new request is authorized (READ, then MANAGE), validated and
 * compared against the state the caller saw, and every refusal there writes nothing durable.
 *
 * Installing and removing an anchor move pointers across its region and run through the topology coordinator
 * (`page-transition`). Replacing an existing anchor's bindings moves no pointer and runs as a `policy-edit` with
 * a page scope. Nothing here is the HTTP mapping; leaf 7 owns that.
 */

const logger = () => createLogger('crowi:authorization:anchor-ops');

export const PAGE_POLICY_PUT = 'pages.access.policy.put';
export const PAGE_POLICY_DELETE = 'pages.access.policy.delete';

export type InheritedSource = { policyId: string; headRevision: string };

export type PageAccessPolicyConfirmation = {
  confirmDestructive?: boolean;
  confirmationDigest?: string;
  confirmationReason?: PageDestructiveReason | 'link-claims-retired';
  /** The link-claim confirmation carried along with a confirmation of another reason. */
  linkClaimConfirmationDigest?: string;
};

export type PageAccessPolicyPutAction = { kind: 'put'; bindings: UnvalidatedBinding[] } & PageAccessPolicyConfirmation &
  ({ expectedRevision: null; expectedInheritedSource: InheritedSource } | { expectedRevision: string; expectedInheritedSource?: never });

export type PageAccessPolicyDeleteAction = {
  kind: 'delete';
  expectedRevision: string;
  expectedInheritedSource: InheritedSource;
} & PageAccessPolicyConfirmation;

export type PageAccessPolicyAction = PageAccessPolicyPutAction | PageAccessPolicyDeleteAction;

export interface PageAccessPolicyCommandInput {
  pageId: Types.ObjectId;
  actorId: Types.ObjectId;
  idempotencyKey: string;
  action: PageAccessPolicyAction;
  /** The edit channel recorded on the anchor's history entry. */
  source?: string;
  /** The dispatcher the request shares with the admin sweep; it carries the registered ports. */
  dispatcher?: AuthorizationOperationDispatcher;
  /**
   * Set only by the approval of a stored permission-change plan, never from HTTP: the intent and fingerprint fixed at
   * approval. The operation is accepted from them as they are; the new-request reads, authorization and comparisons
   * below do not run, because the post-acceptance validation owns them.
   */
  planContext?: PageAccessPolicyPlanContext;
  /**
   * Called once an operation that moves pointers is accepted (created, or taken up again), before anything of it runs.
   * A failure is logged and the operation runs on.
   */
  onAccepted?: (operationId: string) => void | Promise<void>;
}

export interface PageAccessPolicyPlanContext {
  kind: 'page-transition' | 'policy-edit';
  intent: Record<string, unknown>;
  fingerprint: string;
}

export type PageAccessPolicyCommandOutcome =
  | { outcome: 'applied' | 'applied-then-superseded'; operationId: string; action: 'put' | 'delete'; policyId: string; policyRevision: string }
  | { outcome: 'hidden' | 'not-found' | 'forbidden' }
  | { outcome: 'pending'; operationId: string }
  | { outcome: 'busy'; operationId?: string; retryAt?: string }
  | { outcome: 'idempotency-conflict' }
  /** The change would take link access away and that has not been confirmed: nothing was started. */
  | { outcome: 'link-claim-confirmation-required'; details: LinkClaimRetirementConfirmation }
  /** Link claims left over from before could not all be retired, so the edit that would share by link again was not started. */
  | { outcome: 'link-claims-pending' }
  | { outcome: 'invalid-request'; code: string; bindingErrors?: { index: number; code: string }[] }
  | { outcome: 'failed'; code: string; replay: boolean; digest?: string; reason?: string }
  | { outcome: 'internal-error' };

const CONFIRMATION_DIGEST = /^[0-9a-f]{64}$/;
const newOwner = (): string => `page-policy:${randomBytes(8).toString('hex')}`;

const storedBinding = (b: UnvalidatedBinding): UnvalidatedBinding => ({ principalType: b.principalType, principalId: b.principalId, level: b.level });

const bindingSortKey = (b: UnvalidatedBinding): string => JSON.stringify([b.principalType, b.principalId, b.level]);

/** P-3: the fingerprint of the request as the caller wrote it — never of anything read for it. */
export function pageAccessPolicyFingerprint(input: { pageId: Types.ObjectId; action: PageAccessPolicyAction }): string {
  const { action } = input;
  return sha256Hex(
    canonicalJson({
      pageId: objectIdHex(input.pageId),
      action: action.kind,
      bindings:
        action.kind === 'put'
          ? action.bindings.map(storedBinding).sort((a, b) => (bindingSortKey(a) < bindingSortKey(b) ? -1 : bindingSortKey(a) > bindingSortKey(b) ? 1 : 0))
          : null,
      expectedRevision: action.expectedRevision ?? null,
      expectedInheritedSource: action.expectedInheritedSource
        ? { policyId: action.expectedInheritedSource.policyId, headRevision: action.expectedInheritedSource.headRevision }
        : null,
      confirmDestructive: action.confirmDestructive === true,
      confirmationDigest: action.confirmationDigest ?? null,
      confirmationReason: action.confirmationReason ?? null,
      // Only when sent, so a request written without it keeps the fingerprint it always had.
      ...(action.linkClaimConfirmationDigest !== undefined ? { linkClaimConfirmationDigest: action.linkClaimConfirmationDigest } : {}),
    }),
  );
}

// ---------------------------------------------------------------------------------------------
// The state a request compares against
// ---------------------------------------------------------------------------------------------

export type PageAccessPolicyState =
  /**
   * `effective` is the head the caller is told it inherits and compares against. Under a "follows the default" policy that
   * is the root, and `overlay` holds the policy the Page points at (`own`: the user page's own, which is not re-pointed).
   */
  | { kind: 'inherited'; page: PageVersionEvidence; effective: PolicySnapshotHead; overlay: { policy: PolicySnapshotHead; own: boolean } | null }
  | { kind: 'explicit'; page: PageVersionEvidence; own: PolicySnapshotHead; inherited: ResolvedAnchor | null };

/**
 * P-2 / leaf 7 preview: whether the Page is an anchor now, the head it is compared at, and — for an anchor — the
 * source a removal would land on, resolved with the Page itself ignored. `null` when the Page or a pointer it rests
 * on cannot be read, or when `/` holds a policy of its own.
 */
export async function readPageAccessPolicyState(crowi: Crowi, pageId: Types.ObjectId): Promise<PageAccessPolicyState | null> {
  let page: PageVersionEvidence | null;
  try {
    page = await loadRawPageVersionEvidence(crowi, pageId);
  } catch (err) {
    if (err instanceof PageEvidenceMalformedError) return null;
    throw err;
  }
  if (!page || !page.effectiveAccessPolicyId) return null;
  let own: PolicySnapshotHead | null;
  try {
    own = await readOwnAnchorPolicy(crowi, { _id: page.pageId, effectiveAccessPolicyId: page.effectiveAccessPolicyId });
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return null;
    throw err;
  }
  if (own && !isFollowsDefaultHead(own)) {
    // `/` never holds its own policy: one found there is unverifiable state, hidden like a broken snapshot.
    if (isTopPagePath(page.path)) return null;
    const inherited = await resolveNearestAnchor(crowi, page.path, { ignoreAnchorPageIds: [objectIdHex(page.pageId)] });
    return { kind: 'explicit', page, own, inherited: inherited.kind === 'ok' ? inherited.anchor : null };
  }
  const effective = own ?? (await readCurrentPolicy(crowi, page.effectiveAccessPolicyId));
  if (!effective) return null;
  if (!isFollowsDefaultHead(effective)) return { kind: 'inherited', page, effective, overlay: null };
  const root = await readPolicyByScope(crowi, { kind: 'root' });
  return root ? { kind: 'inherited', page, effective: root, overlay: { policy: effective, own: !!own } } : null;
}

/** What a removal of the Page's own policy lands on: what the caller is shown and confirms, before anything moves. */
export type RemovalLanding = Readonly<{
  /** The head the caller compares against. */
  head: PolicySnapshotHead;
  anchorPageId: Types.ObjectId | null;
  /** The bindings that decide once the removal is done. */
  bindings: readonly CanonicalPageAccessBinding[];
  /**
   * Set for a user page itself with an owner: nothing is re-pointed, its own policy is rewritten, either to follow the
   * default again (`followsDefault`) or, under an ancestor anchor, to that anchor's bindings with the owner added.
   */
  home: { ownerHex: string; followsDefault: boolean } | null;
}>;

/** `null` when the landing cannot be read. */
export async function readRemovalLanding(crowi: Crowi, page: { path: string }, inherited: ResolvedAnchor): Promise<RemovalLanding | null> {
  const owner = isUserHomePagePath(page.path) ? await resolveUserHomeOwner(crowi, page.path) : null;
  const target = inherited.policy;
  if (owner) {
    const stored = await readCurrentPolicyGrants(crowi, target).catch((err) => {
      if (err instanceof SnapshotIntegrityError) return null;
      throw err;
    });
    if (!stored) return null;
    const ownerHex = objectIdHex(owner);
    const followsDefault = inherited.kind === 'root';
    const bindings = followsDefault
      ? composeWithDefault(stored, ownerHex)
      : canonicalizeBindings(
          withOwnerBinding(
            stored.map((b) => ({ ...b })),
            ownerHex,
          ) as CanonicalPageAccessBinding[],
        ).sorted;
    return { head: target, anchorPageId: inherited.anchorPageId, bindings, home: { ownerHex, followsDefault } };
  }
  const bindings = await readVerifiedBindings(crowi, target);
  if (!bindings) return null;
  if (!isFollowsDefaultHead(target)) return { head: target, anchorPageId: inherited.anchorPageId, bindings, home: null };
  const root = await readPolicyByScope(crowi, { kind: 'root' });
  return root ? { head: root, anchorPageId: null, bindings, home: null } : null;
}

const sameSource = (head: PolicySnapshotHead | null, source: InheritedSource): boolean =>
  !!head && objectIdHex(head._id) === source.policyId && head.headRevision === source.headRevision;

// ---------------------------------------------------------------------------------------------
// The command
// ---------------------------------------------------------------------------------------------

function mapStoredSuccess(result: unknown): PageAccessPolicyCommandOutcome | null {
  if (!isRecord(result) || 'failure' in result) return null;
  if (result.kind !== 'applied' && result.kind !== 'applied-then-superseded') return null;
  if (!isLowercaseObjectIdHex(result.operationId) || !isLowercaseObjectIdHex(result.policyId) || !isLowercaseObjectIdHex(result.policyRevision)) return null;
  if (result.action !== 'put' && result.action !== 'delete') return null;
  return {
    outcome: result.kind,
    operationId: result.operationId as string,
    action: result.action,
    policyId: result.policyId as string,
    policyRevision: result.policyRevision as string,
  };
}

const failureCodeOf = (result: unknown): string | null =>
  isRecord(result) && isRecord(result.failure) && typeof result.failure.code === 'string' ? result.failure.code : null;

interface StartRequest {
  kind: 'page-transition' | 'policy-edit';
  command: string;
  fingerprint: string;
  intent: Record<string, unknown>;
}

type ExecutorResult = PointerExecution;

async function executeHeld(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  token: string,
  context: DispatchContext,
  permit: FreshStartPermit | null,
): Promise<ExecutorResult> {
  if (operation.kind === 'policy-edit') return executePagePolicyEdit(crowi, operation, token, context, permit);
  return permit ? beginPointerOperation(crowi, operation, token, permit, context) : reconcilePointerOperation(crowi, operation, token, context);
}

/** Accept one request (or reach the operation its key already names) and drive it as far as it goes now. */
async function startOperation(crowi: Crowi, input: PageAccessPolicyCommandInput, request: StartRequest): Promise<PageAccessPolicyCommandOutcome> {
  const begun = await beginAuthorizationOperation(crowi, {
    kind: request.kind,
    actorKey: objectIdHex(input.actorId),
    command: request.command,
    idempotencyKey: input.idempotencyKey,
    requestFingerprint: request.fingerprint,
    intent: request.intent,
    owner: newOwner(),
  });
  switch (begun.kind) {
    case 'invalid-envelope':
      return { outcome: 'invalid-request', code: begun.code };
    case 'idempotency-conflict':
      return { outcome: 'idempotency-conflict' };
    case 'busy':
      return { outcome: 'busy', operationId: objectIdHex(begun.operationId), retryAt: begun.retryAt.toISOString() };
    case 'replay': {
      if (begun.state === 'failed') {
        const code = failureCodeOf(begun.result);
        return code ? { outcome: 'failed', code, replay: true } : { outcome: 'internal-error' };
      }
      return mapStoredSuccess(begun.result) ?? { outcome: 'internal-error' };
    }
    case 'created':
    case 'resume': {
      const dispatcher = input.dispatcher;
      const context: DispatchContext = {
        ports: dispatcher?.ports ?? createDefaultAuthorizationPorts(),
        portNotRegistered: () => undefined,
      };
      const permit = begun.kind === 'created' ? begun.freshStartPermit : null;
      if (input.onAccepted && begun.operation.kind === 'page-transition') {
        try {
          await input.onAccepted(objectIdHex(begun.operation._id));
        } catch (err) {
          logger().warn('acceptance of a page policy operation could not be reported', {
            errorName: err instanceof Error ? err.name : 'unknown',
            operationId: objectIdHex(begun.operation._id),
          });
        }
      }
      const executed = await executeHeld(crowi, begun.operation, begun.token, context, permit);
      const operationId = objectIdHex(begun.operation._id);
      const stored = await readAuthorizationOperationPrimary(crowi, begun.operation._id);
      if (executed.outcome === 'completed') return mapStoredSuccess(stored?.result) ?? { outcome: 'internal-error' };
      if (executed.outcome === 'failed') {
        const code = failureCodeOf(stored?.result);
        if (!code) return { outcome: 'internal-error' };
        return { outcome: 'failed', code, replay: false, ...(executed.details ?? {}) };
      }
      return { outcome: 'pending', operationId };
    }
  }
}

/** The bindings an intent's publication decides with: for a marked publication, the current default composed for its owner. */
export async function decidingBindingsOfIntent(crowi: Crowi, intent: Record<string, unknown>): Promise<readonly UnvalidatedBinding[] | null> {
  const bindings = readIntentBindings(intent.bindings);
  const policy = isRecord(intent.policy) ? intent.policy : null;
  if (!bindings || policy?.followsDefault !== true || !isLowercaseObjectIdHex(policy.ownerId)) return bindings;
  const root = await readPolicyByScope(crowi, { kind: 'root' });
  const stored = root ? await readVerifiedBindings(crowi, root) : null;
  // An unreadable default is treated as not sharing by link, so the change asks before taking access away.
  return stored ? composeWithDefault(stored, policy.ownerId as string) : bindings;
}

/**
 * Which Pages an edit retires link claims on, before it starts and after it applied (the Pages are chosen by the
 * policy they follow). `before` runs only when the policy the edit leaves behind shares by link: it is what keeps
 * claims a failed or unfinished disable left over from coming back.
 */
async function linkRetirementOf(
  crowi: Crowi,
  intent: Record<string, unknown>,
): Promise<{ sharesAfter: boolean; before: LinkRetirementTarget; after: LinkRetirementTarget } | null> {
  const bindings = await decidingBindingsOfIntent(crowi, intent);
  const id = (value: unknown): Types.ObjectId | null => (isLowercaseObjectIdHex(value) ? new Types.ObjectId(value as string) : null);
  const shares = (list: readonly UnvalidatedBinding[]): boolean => linkShareOf(list) !== null;
  if (intent.mode === 'replace') {
    const policyId = isRecord(intent.policy) ? id(intent.policy.policyId) : null;
    return policyId && bindings ? { sharesAfter: shares(bindings), before: { policyId }, after: { policyId } } : null;
  }
  const pointer = isRecord(intent.pointer) ? intent.pointer : null;
  if (!pointer || !isRecord(pointer.expected) || typeof pointer.anchorPath !== 'string') return null;
  const targetId = id(pointer.targetPolicyId);
  const regionPath = pointer.anchorPath;
  if (!targetId) return null;
  if (intent.mode === 'install') {
    const inherited = id(pointer.expected.inheritedPolicyId);
    return inherited && bindings ? { sharesAfter: shares(bindings), before: { policyId: inherited, regionPath }, after: { policyId: targetId } } : null;
  }
  const own = id(pointer.expected.anchorPolicyId);
  if (!own) return null;
  const head = await readCurrentPolicy(crowi, targetId);
  const landing = head ? await readVerifiedBindings(crowi, head) : null;
  // A landing policy that cannot be read is treated as sharing, so the leftovers are retired before anything moves.
  return { sharesAfter: !landing || linkShareOf(landing) !== null, before: { policyId: own }, after: { policyId: targetId, regionPath } };
}

type LinkRetirementTarget = { policyId: Types.ObjectId; regionPath?: string };

/** The link-claim digest this request confirms: its own when it confirms that reason alone, else the one carried. */
const confirmedLinkClaimDigest = (action: PageAccessPolicyAction): string | undefined => {
  if (action.confirmDestructive !== true || action.confirmationDigest === undefined || action.confirmationReason === undefined) return undefined;
  return action.confirmationReason === 'link-claims-retired' ? action.confirmationDigest : action.linkClaimConfirmationDigest;
};

/** A new direct request that would take link access away answers with the warning instead of starting. */
async function checkLinkClaimConfirmation(
  crowi: Crowi,
  input: PageAccessPolicyCommandInput,
  request: StartRequest,
): Promise<Extract<PageAccessPolicyCommandOutcome, { outcome: 'link-claim-confirmation-required' }> | null> {
  const target = linkClaimRetirementTargetOf({
    command: request.command,
    intent: request.intent,
    decidingBindings: await decidingBindingsOfIntent(crowi, request.intent),
  });
  if (!target) return null;
  const {
    confirmDestructive: _destructive,
    confirmationDigest: _digest,
    confirmationReason: _reason,
    linkClaimConfirmationDigest: _link,
    ...unconfirmed
  } = input.action;
  const digest = linkClaimConfirmationDigestOf({
    kind: 'page-policy',
    actorId: objectIdHex(input.actorId),
    scope: [
      pageAccessPolicyFingerprint({ pageId: input.pageId, action: unconfirmed as PageAccessPolicyAction }),
      target.kind,
      target.kind === 'pointer' ? target.anchorPath : null,
      target.kind === 'replace' ? objectIdHex(target.policyId) : target.newPolicy ? null : objectIdHex(target.targetPolicyId),
    ],
  });
  const details = await requireLinkClaimRetirementConfirmation(crowi, {
    target,
    actorId: input.actorId,
    digest,
    confirmedDigest: confirmedLinkClaimDigest(input.action),
  });
  return details ? { outcome: 'link-claim-confirmation-required', details } : null;
}

/** A new request (never a resend): retire leftover link claims around the operation (after it too, for an edit). */
async function startNewOperation(crowi: Crowi, input: PageAccessPolicyCommandInput, request: StartRequest): Promise<PageAccessPolicyCommandOutcome> {
  // A plan's approval asked already; nothing is retired or started before the answer.
  if (!input.planContext) {
    const unconfirmed = await checkLinkClaimConfirmation(crowi, input, request);
    if (unconfirmed) return unconfirmed;
  }
  const retirement = await linkRetirementOf(crowi, request.intent);
  const { retireDisabledLinkClaimsUnder } = await import('./link-share');
  if (retirement?.sharesAfter) {
    const before = await retireDisabledLinkClaimsUnder(crowi, { ...retirement.before, actorId: input.actorId });
    if (before.kind === 'incomplete') return { outcome: 'link-claims-pending' };
  }
  const outcome = await startOperation(crowi, input, request);
  // A pointer operation retires its own claims as it completes, whoever completes it.
  if (retirement && request.kind === 'policy-edit' && (outcome.outcome === 'applied' || outcome.outcome === 'applied-then-superseded')) {
    await retireDisabledLinkClaimsUnder(crowi, { ...retirement.after, actorId: input.actorId });
  }
  return outcome;
}

/** READ then MANAGE on the Page, before anything durable. Hidden and not-found are told apart only as the read decision tells them. */
async function authorizeManage(
  crowi: Crowi,
  input: { page: PageVersionEvidence | null; actorId: Types.ObjectId },
): Promise<{ ok: true } | { ok: false; outcome: 'hidden' | 'not-found' | 'forbidden' }> {
  const page = input.page;
  if (!page || page.redirectTo !== null) return { ok: false, outcome: 'not-found' };
  const snapshot = snapshotOfEvidence(page);
  const read = await authorizePageMutation(crowi, snapshot, input.actorId, 'read');
  if (read !== 'allow') return { ok: false, outcome: 'hidden' };
  const manage = await authorizePageMutation(crowi, snapshot, input.actorId, 'manage');
  if (manage === 'deny-forbidden') return { ok: false, outcome: 'forbidden' };
  if (manage !== 'allow') return { ok: false, outcome: 'hidden' };
  return { ok: true };
}

/** R-3 at the request: the actor holds MANAGE over every pre-change policy in the anchor's region (nested anchors excluded). */
async function authorizeRegion(crowi: Crowi, input: { page: PageVersionEvidence; actorId: Types.ObjectId }): Promise<'allow' | 'forbidden' | 'unavailable'> {
  const heads = new Map<string, PolicySnapshotHead>();
  let after: Types.ObjectId | null = null;
  for (;;) {
    const batch = await scanRegion(crowi, { rootPath: input.page.path, rootPageId: input.page.pageId, excludeNestedAnchors: true, after });
    for (const member of batch.members) {
      // A member without a pointer is the operation's to report (recovery-required); it gives no policy to authorize against.
      if (member.kind !== 'page' || !member.effectiveAccessPolicyId) continue;
      const key = objectIdHex(member.effectiveAccessPolicyId);
      if (heads.has(key)) continue;
      const head = await readCurrentPolicy(crowi, member.effectiveAccessPolicyId);
      if (!head) return 'unavailable';
      heads.set(key, head);
    }
    if (!batch.next) break;
    after = batch.next;
  }
  const targets: StructuralTarget[] = [...heads.values()].map((policy) => ({ policy }));
  const decided = await authorizeStructuralPolicy(crowi, { actorId: input.actorId, targets });
  if (decided.kind === 'allow') return 'allow';
  return decided.kind === 'unavailable' ? 'unavailable' : 'forbidden';
}

const confirmationOf = (action: PageAccessPolicyAction, digest: string | null): OperationConfirmation =>
  action.confirmDestructive === true &&
  typeof action.confirmationDigest === 'string' &&
  action.confirmationReason !== undefined &&
  // Confirms the link claims, never a snapshot or a removal target.
  action.confirmationReason !== 'link-claims-retired' &&
  (digest === null || action.confirmationDigest === digest)
    ? { destructive: true, digest: action.confirmationDigest, reason: action.confirmationReason }
    : { destructive: false };

/**
 * The one entrance leaf 7 calls (I-1): put or delete a Page's own policy. See the module comment for the order;
 * every refusal before `beginAuthorizationOperation` creates no operation, snapshot or marker.
 */
export async function writePageAccessPolicyCommand(crowi: Crowi, input: PageAccessPolicyCommandInput): Promise<PageAccessPolicyCommandOutcome> {
  if (readRequestAuthority(crowi).mode !== 'model') return { outcome: 'failed', code: 'policy-model-required', replay: false };
  const { action } = input;
  if (action.confirmationDigest !== undefined && !CONFIRMATION_DIGEST.test(action.confirmationDigest))
    return { outcome: 'invalid-request', code: 'confirmation-digest' };
  if (action.linkClaimConfirmationDigest !== undefined && !CONFIRMATION_DIGEST.test(action.linkClaimConfirmationDigest))
    return { outcome: 'invalid-request', code: 'link-claim-confirmation-digest' };
  const command = action.kind === 'put' ? PAGE_POLICY_PUT : PAGE_POLICY_DELETE;
  const fingerprint = input.planContext?.fingerprint ?? pageAccessPolicyFingerprint({ pageId: input.pageId, action });

  // A request whose key already names an operation is answered by that operation, whatever the state reads now.
  const existing = await readAuthorizationOperationByIdentity(crowi, { actorKey: objectIdHex(input.actorId), command, idempotencyKey: input.idempotencyKey });
  if (existing) {
    if (existing.requestFingerprint !== fingerprint) return { outcome: 'idempotency-conflict' };
    return startOperation(crowi, input, {
      kind: existing.kind === 'policy-edit' ? 'policy-edit' : 'page-transition',
      command,
      fingerprint,
      intent: isRecord(existing.intent) ? existing.intent : {},
    });
  }

  if (input.planContext) {
    return startNewOperation(crowi, input, { kind: input.planContext.kind, command, fingerprint, intent: input.planContext.intent });
  }

  // A new request: READ, then MANAGE.
  let page: PageVersionEvidence | null;
  try {
    page = await loadRawPageVersionEvidence(crowi, input.pageId);
  } catch (err) {
    if (err instanceof PageEvidenceMalformedError) return { outcome: 'hidden' };
    throw err;
  }
  const authorized = await authorizeManage(crowi, { page, actorId: input.actorId });
  if (!authorized.ok) return { outcome: authorized.outcome };
  const evidence = page as PageVersionEvidence;

  // `/` follows the root policy. Its region is the whole wiki, so an install would re-point every Page while Pages
  // created later still resolve to the root; with no own policy there, a removal has nothing to remove either.
  if (isTopPagePath(evidence.path)) return { outcome: 'failed', code: ROOT_PAGE_FOLLOWS_DEFAULT, replay: false };

  // PUT validates its bindings before anything else is compared.
  let validated: Awaited<ReturnType<typeof validatePageAccessBindings>> | null = null;
  let owner = action.kind === 'put' ? await resolveUserHomeOwner(crowi, evidence.path) : null;
  if (owner) {
    const ownHead = await readOwnAnchorPolicy(crowi, { _id: evidence.pageId, effectiveAccessPolicyId: evidence.effectiveAccessPolicyId });
    if (await isPreviousOwnersPage(crowi, { pageId: evidence.pageId, path: evidence.path, ownHead, ownerId: owner })) owner = null;
  }
  const ownerHex = owner ? objectIdHex(owner) : undefined;
  if (action.kind === 'put') {
    validated = await validatePageAccessBindings(crowi, ownerHex ? withOwnerBinding(action.bindings, ownerHex) : action.bindings, { ownerId: ownerHex });
    if (validated.kind === 'invalid')
      return { outcome: 'invalid-request', code: 'validation-error', bindingErrors: validated.errors.map((e) => ({ index: e.index, code: e.code })) };
    if (validated.kind === 'limit-exceeded')
      return { outcome: 'invalid-request', code: 'validation-error', bindingErrors: [{ index: validated.limit, code: 'limit-exceeded' }] };
  }

  const state = await readPageAccessPolicyState(crowi, input.pageId);
  if (!state) return { outcome: 'hidden' };

  // The gate: another topology holding it is given one bounded chance to finish; a live holder means busy, and no operation is created.
  if (action.kind === 'delete' || action.expectedRevision === null) {
    if ((await readPointerOperationGate(crowi)).operationId) {
      if (input.dispatcher) await resumeExpiredHierarchyHolder(crowi, input.dispatcher);
      const after = await readPointerOperationGate(crowi);
      if (after.operationId) return { outcome: 'busy', operationId: objectIdHex(after.operationId) };
    }
    // A pending topology still owing work over an overlapping region (its strict barrier, its release) is waited for.
    const overlapping = await findOverlappingPendingTopology(crowi, evidence.path);
    if (overlapping) return { outcome: 'busy', operationId: objectIdHex(overlapping) };
  }

  const audit = null;
  const source = input.source ?? 'system';
  const pageHex = objectIdHex(input.pageId);
  /** A rewrite of the Page's own policy that re-points nothing. */
  const editOwnPolicy = (
    head: PolicySnapshotHead,
    edit: { bindings: UnvalidatedBinding[]; digest: string; policy: object; expectedDefault?: object | null },
  ) => {
    const policyHex = objectIdHex(head._id);
    return startNewOperation(crowi, input, {
      kind: 'policy-edit',
      command,
      fingerprint,
      intent: {
        version: 1,
        mode: 'replace',
        policy: { policyId: policyHex, policyRevision: objectIdHex(new Types.ObjectId()), expectedHeadRevision: head.headRevision, ...edit.policy },
        bindings: edit.bindings,
        confirmation: confirmationOf(action, edit.digest),
        anchor: { pageId: pageHex, actorId: objectIdHex(input.actorId), source },
        audit,
        invalidation: { kind: 'policy', policyId: policyHex },
        ...(edit.expectedDefault ? { expectedDefault: edit.expectedDefault } : {}),
      },
    });
  };
  const ownerPolicy = ownerHex ? { ownerId: ownerHex } : {};

  if (action.kind === 'put' && action.expectedRevision !== null) {
    // Replace the bindings of the Page's own policy.
    if (state.kind !== 'explicit' || state.own.headRevision !== action.expectedRevision)
      return { outcome: 'failed', code: 'policy-revision-stale', replay: false };
    const ok = validated as Extract<NonNullable<typeof validated>, { kind: 'ok' }>;
    return editOwnPolicy(state.own, { bindings: ok.bindings.map(storedBinding), digest: ok.digest, policy: ownerPolicy });
  }

  if (action.kind === 'put') {
    // Install (or reinstall a retained policy): the Page is not an anchor now, and its effective source is the one the caller saw.
    if (state.kind !== 'inherited' || !sameSource(state.effective, action.expectedInheritedSource as InheritedSource)) {
      return { outcome: 'failed', code: 'policy-revision-stale', replay: false };
    }
    const ok = validated as Extract<NonNullable<typeof validated>, { kind: 'ok' }>;
    // The head the Page points at: the inherited source, or under a user page the marked policy composed from it.
    const pointerHead = state.overlay?.policy ?? state.effective;
    const expectedDefault = state.overlay ? { policyId: objectIdHex(state.effective._id), headRevision: state.effective.headRevision } : null;
    if (state.overlay?.own) {
      // The user page itself keeps its policy: it is edited into an individual one, and nothing is re-pointed.
      return editOwnPolicy(pointerHead, { bindings: ok.bindings.map(storedBinding), digest: ok.digest, policy: ownerPolicy, expectedDefault });
    }

    const retained = await readPolicyByScope(crowi, { kind: 'page', anchorPageId: input.pageId });
    if (retained) {
      // R-4: a retained policy still referenced elsewhere (trash, stubs, other Pages) needs MANAGE over its head too.
      const references = await listPolicyReferences(crowi, { policyId: retained._id, excludePageId: input.pageId, limit: 1 });
      if (references.count > 0) {
        const decided = await authorizeStructuralPolicy(crowi, { actorId: input.actorId, targets: [{ policy: retained }] });
        if (decided.kind === 'deny') return { outcome: 'forbidden' };
        if (decided.kind === 'unavailable') return { outcome: 'hidden' };
      }
    }
    const region = await authorizeRegion(crowi, { page: evidence, actorId: input.actorId });
    if (region === 'forbidden') return { outcome: 'forbidden' };
    if (region === 'unavailable') return { outcome: 'hidden' };

    const policyId = retained?._id ?? new Types.ObjectId();
    const policyRevision = objectIdHex(new Types.ObjectId()) as LowercaseObjectIdHex;
    const mode = 'install';
    return startNewOperation(crowi, input, {
      kind: 'page-transition',
      command,
      fingerprint,
      intent: {
        version: 1,
        mode,
        transition: {
          kind: 'pointer',
          targetDigest: pointerTargetDigest({ mode, anchorPageId: input.pageId, anchorPath: evidence.path, targetPolicyId: policyId }),
          region: { kind: 'path-prefix', prefix: evidence.path },
        },
        pointer: {
          anchorPageId: pageHex,
          anchorPath: evidence.path,
          targetPolicyId: objectIdHex(policyId),
          targetHeadRevision: policyRevision,
          newPolicy: !retained,
          expected: {
            anchorPolicyId: null,
            anchorHeadRevision: null,
            inheritedPolicyId: objectIdHex(pointerHead._id),
            inheritedHeadRevision: pointerHead.headRevision,
            ...(expectedDefault ? { defaultPolicyId: expectedDefault.policyId, defaultHeadRevision: expectedDefault.headRevision } : {}),
          },
          removalDigest: null,
          actorId: objectIdHex(input.actorId),
          source,
          historyAction: 'install',
          linkClaimRetirement: 'policy-changed',
        },
        policy: {
          policyId: objectIdHex(policyId),
          policyRevision,
          expectedHeadRevision: retained?.headRevision ?? null,
          ...ownerPolicy,
        },
        bindings: ok.bindings.map(storedBinding),
        confirmation: confirmationOf(action, ok.digest),
        audit,
        invalidation: { kind: 'policy', policyId: objectIdHex(policyId) },
      },
    });
  }

  // Remove: the Page is an anchor at the caller's revision, and the source it would land on is the one the caller saw.
  if (state.kind !== 'explicit' || state.own.headRevision !== action.expectedRevision || !state.inherited) {
    return { outcome: 'failed', code: 'policy-revision-stale', replay: false };
  }
  const landing = await readRemovalLanding(crowi, evidence, state.inherited);
  if (!landing) return { outcome: 'hidden' };
  if (!sameSource(landing.head, action.expectedInheritedSource)) return { outcome: 'failed', code: 'policy-revision-stale', replay: false };
  const removalDigest = canonicalizeBindings(landing.bindings).digest;
  const expectedDefault =
    landing.home?.followsDefault || isFollowsDefaultHead(state.inherited.policy)
      ? { policyId: objectIdHex(landing.head._id), headRevision: landing.head.headRevision }
      : null;
  if (landing.home) {
    const { ownerHex: home, followsDefault } = landing.home;
    return editOwnPolicy(state.own, {
      // I-3: never a copy of the root; an ancestor's bindings are copied, since nothing composes them.
      bindings: followsDefault ? [{ principalType: 'user', principalId: home, level: 'manage' }] : landing.bindings.map(storedBinding),
      digest: removalDigest,
      policy: { ownerId: home, ...(followsDefault ? { followsDefault: true } : { preserve: true }) },
      expectedDefault,
    });
  }
  const target = state.inherited.policy;
  const mode = 'remove';
  return startNewOperation(crowi, input, {
    kind: 'page-transition',
    command,
    fingerprint,
    intent: {
      version: 1,
      mode,
      transition: {
        kind: 'pointer',
        targetDigest: pointerTargetDigest({ mode, anchorPageId: input.pageId, anchorPath: evidence.path, targetPolicyId: target._id }),
        region: { kind: 'path-prefix', prefix: evidence.path },
      },
      pointer: {
        anchorPageId: pageHex,
        anchorPath: evidence.path,
        targetPolicyId: objectIdHex(target._id),
        targetHeadRevision: target.headRevision,
        newPolicy: false,
        expected: {
          anchorPolicyId: objectIdHex(state.own._id),
          anchorHeadRevision: state.own.headRevision,
          inheritedPolicyId: objectIdHex(target._id),
          inheritedHeadRevision: target.headRevision,
          ...(expectedDefault ? { defaultPolicyId: expectedDefault.policyId, defaultHeadRevision: expectedDefault.headRevision } : {}),
        },
        removalDigest,
        actorId: objectIdHex(input.actorId),
        source,
        historyAction: 'remove',
        linkClaimRetirement: 'policy-changed',
      },
      confirmation: confirmationOf(action, removalDigest),
      audit,
      invalidation: { kind: 'policy', policyId: objectIdHex(state.own._id) },
    },
  });
}

/** Leaf 7's install entry: a PUT against an inherited Page. */
export function installAnchorCommand(
  crowi: Crowi,
  input: Omit<PageAccessPolicyCommandInput, 'action'> & { action: Extract<PageAccessPolicyPutAction, { expectedRevision: null }> },
): Promise<PageAccessPolicyCommandOutcome> {
  return writePageAccessPolicyCommand(crowi, input);
}

/** Leaf 7's removal entry: a DELETE of the Page's own policy, landing on the inherited source the caller saw. */
export function removeAnchorCommand(
  crowi: Crowi,
  input: Omit<PageAccessPolicyCommandInput, 'action'> & { action: PageAccessPolicyDeleteAction },
): Promise<PageAccessPolicyCommandOutcome> {
  return writePageAccessPolicyCommand(crowi, input);
}

// ---------------------------------------------------------------------------------------------
// Replacing an anchor's bindings (policy-edit, page scope)
// ---------------------------------------------------------------------------------------------

type PagePolicyEditIntent = {
  policyId: Types.ObjectId;
  policyRevision: LowercaseObjectIdHex;
  expectedHeadRevision: LowercaseObjectIdHex | null;
  bindings: UnvalidatedBinding[];
  confirmation: OperationConfirmation;
  pageId: Types.ObjectId;
  actorId: Types.ObjectId;
  source: string;
  ownerId?: string;
  /** Publish a "follows the default" snapshot: `bindings` are the owner's `manage` alone. */
  followsDefault: boolean;
  /** Keep every stored binding as it is (inactive ones included) and only add the owner's. */
  preserve: boolean;
  /** The root head the request compared, compared again right before publishing. */
  expectedDefault: { policyId: Types.ObjectId; headRevision: string } | null;
};

function readExpectedDefault(raw: unknown): PagePolicyEditIntent['expectedDefault'] {
  if (!isRecord(raw) || !isLowercaseObjectIdHex(raw.policyId) || typeof raw.headRevision !== 'string') return null;
  return { policyId: new Types.ObjectId(raw.policyId as string), headRevision: raw.headRevision };
}

function readPagePolicyEditIntent(operation: Pick<AuthorizationOperationDocument, 'intent'>): PagePolicyEditIntent | null {
  const policy = readPolicyEditIntent(operation);
  const intent = operation.intent;
  if (!policy || !isRecord(intent) || intent.mode !== 'replace' || !isRecord(intent.anchor)) return null;
  const bindings = readIntentBindings(intent.bindings);
  const confirmation = readIntentConfirmation(intent.confirmation);
  if (!bindings || !confirmation) return null;
  if (!isLowercaseObjectIdHex(intent.anchor.pageId) || !isLowercaseObjectIdHex(intent.anchor.actorId)) return null;
  return {
    policyId: policy.policyId,
    policyRevision: policy.policyRevision as LowercaseObjectIdHex,
    expectedHeadRevision: policy.expectedHeadRevision as LowercaseObjectIdHex | null,
    bindings,
    confirmation,
    pageId: new Types.ObjectId(intent.anchor.pageId as string),
    actorId: new Types.ObjectId(intent.anchor.actorId as string),
    source: typeof intent.anchor.source === 'string' ? intent.anchor.source : 'system',
    ...(isRecord(intent.policy) && isLowercaseObjectIdHex(intent.policy.ownerId) ? { ownerId: intent.policy.ownerId as string } : {}),
    followsDefault: isRecord(intent.policy) && intent.policy.followsDefault === true,
    preserve: isRecord(intent.policy) && intent.policy.preserve === true,
    expectedDefault: readExpectedDefault(intent.expectedDefault),
  };
}

const PAGE_POLICY_EDIT_COMMANDS: readonly string[] = [PAGE_POLICY_PUT, PAGE_POLICY_DELETE, USER_HOME_COMMAND];

/** Whether a stored policy-edit operation is a page policy replacement (as opposed to the root replacement). */
export const isPagePolicyEdit = (operation: Pick<AuthorizationOperationDocument, 'command' | 'intent'>): boolean =>
  PAGE_POLICY_EDIT_COMMANDS.includes(operation.command) && isRecord(operation.intent) && operation.intent.mode === 'replace';

/** S-3 for a replacement: the anchor's history entry, written once (its operation id makes a resend idempotent). */
async function recordReplacement(handle: OperationHandle, edit: PagePolicyEditIntent): Promise<'done' | 'pending' | 'lease-lost'> {
  if (handle.progress.historyRecorded === true) return 'done';
  // A Page that is no longer this policy's anchor (removed or moved since) has no entry to carry: the head is what changed.
  const current = await loadRawPageVersionEvidence(handle.crowi, edit.pageId).catch(() => null);
  if (!current || !current.effectiveAccessPolicyId?.equals(edit.policyId) || current.redirectTo !== null) {
    const recorded = await advanceOperationProgress(handle, { historyRecorded: true });
    return recorded === 'recorded' ? 'done' : 'lease-lost';
  }
  const event = await accessPolicyChangedEvent(handle.crowi, {
    action: 'replace',
    operationId: objectIdHex(handle.id),
    before: { policyId: edit.policyId, policyRevision: edit.expectedHeadRevision, own: true },
    after: { policyId: edit.policyId, policyRevision: edit.policyRevision, own: true },
  });
  const outcome = await runPageEventCommand(handle.crowi, {
    pageId: edit.pageId,
    actor: edit.actorId,
    source: toPageHistoryEventSource(edit.source),
    operationId: objectIdHex(handle.id),
    plan: (snapshot) =>
      snapshot
        ? {
            decision: 'write',
            expected: { redirectTo: null, effectiveAccessPolicyId: edit.policyId },
            set: {},
            event,
          }
        : { decision: 'noop', reason: 'gone' },
  });
  if (outcome.status === 'committed' || outcome.status === 'not-found' || outcome.status === 'noop') {
    const recorded = await advanceOperationProgress(handle, { historyRecorded: true });
    return recorded === 'recorded' ? 'done' : 'lease-lost';
  }
  return 'pending';
}

/**
 * D-6: the anchor history a recovery repair's manager addition leaves, the same `access_policy_changed` / `replace`
 * entry a page policy replacement writes, keyed by the repair's own operation id, at most once (the repair's
 * `repairHistoryDone` latch). A policy that is the root, or whose anchor Page no longer points at it, gets no Page
 * history: nothing on a Page changed.
 */
export async function recordRecoveryPolicyHistory(
  handle: OperationHandle,
  input: {
    policyId: Types.ObjectId;
    anchorPageId: Types.ObjectId | null;
    actorId: Types.ObjectId;
    /** The head the repair published over, and the revision it published. */
    expectedHeadRevision: LowercaseObjectIdHex | null;
    policyRevision: LowercaseObjectIdHex;
  },
): Promise<'done' | 'pending' | 'lease-lost'> {
  if (handle.progress.repairHistoryDone === true) return 'done';
  const latch = async () => ((await advanceOperationProgress(handle, { repairHistoryDone: true })) === 'recorded' ? 'done' : 'lease-lost');
  if (!input.anchorPageId) return latch();
  const current = await loadRawPageVersionEvidence(handle.crowi, input.anchorPageId).catch(() => null);
  if (!current || !current.effectiveAccessPolicyId?.equals(input.policyId) || current.redirectTo !== null) return latch();
  if ((await renewOperation(handle)) === 'lease-lost') return 'lease-lost';
  const event = await accessPolicyChangedEvent(handle.crowi, {
    action: 'replace',
    operationId: objectIdHex(handle.id),
    before: { policyId: input.policyId, policyRevision: input.expectedHeadRevision, own: true },
    after: { policyId: input.policyId, policyRevision: input.policyRevision, own: true },
  });
  const outcome = await runPageEventCommand(handle.crowi, {
    pageId: input.anchorPageId,
    actor: input.actorId,
    source: toPageHistoryEventSource('system'),
    operationId: objectIdHex(handle.id),
    plan: (snapshot) =>
      snapshot
        ? {
            decision: 'write',
            expected: { redirectTo: null, effectiveAccessPolicyId: input.policyId },
            set: {},
            event,
          }
        : { decision: 'noop', reason: 'gone' },
  });
  if (outcome.status === 'committed' || outcome.status === 'not-found' || outcome.status === 'noop') return latch();
  return 'pending';
}

/** R-10 for a replacement: it re-points no page, so the receipt names the policy and the head it moved from and to. */
function replaceReceipt(handle: OperationHandle, edit: PagePolicyEditIntent): RestoreReceipt {
  const planContext = readPlanContext(handle.operation.intent);
  const repaired = readRepairCorrelation(handle.operation) !== null;
  return {
    version: 1,
    kind: 'replace',
    planId: planContext?.planId ?? '',
    anchorPageId: objectIdHex(edit.pageId),
    policyId: objectIdHex(edit.policyId),
    headRevisionBefore: edit.expectedHeadRevision,
    headRevisionAfter: edit.policyRevision,
    inheritedSource: null,
    repointedStatus: repaired ? 'unavailable' : 'complete',
    unavailableReason: repaired ? 'repair-completed' : null,
    pages: [],
  };
}

function pagePolicyResults(handle: OperationHandle, edit: PagePolicyEditIntent): { applied: SettleResult; appliedSuperseded: SettleResult } {
  const removal = handle.operation.command === PAGE_POLICY_DELETE;
  // A user page put back on the default answers as a removal does: with the source it now inherits.
  const followed = removal && edit.followsDefault ? edit.expectedDefault : null;
  const base = {
    operationId: objectIdHex(handle.id),
    action: removal ? 'delete' : 'put',
    policyId: followed ? objectIdHex(followed.policyId) : objectIdHex(edit.policyId),
    policyRevision: followed ? followed.headRevision : edit.policyRevision,
  };
  return { applied: { kind: 'applied', ...base }, appliedSuperseded: { kind: 'applied-then-superseded', ...base } };
}

async function executePagePolicyEdit(
  crowi: Crowi,
  operation: AuthorizationOperationDocument,
  token: string,
  context: DispatchContext,
  permit: FreshStartPermit | null,
): Promise<ExecutorResult> {
  const edit = readPagePolicyEditIntent(operation);
  const common = parseCommonIntent(operation.intent);
  if (!edit || !common.ok) {
    const failed = await failAuthorizationOperationInvalidIntent(crowi, operation, token, 'page-policy-intent-invalid');
    return { outcome: failed === 'failed' ? 'failed' : 'lease-lost', details: null };
  }
  const handle = createOperationHandle(crowi, operation, token);
  const fail = async (code: string, details?: { digest?: string; reason?: string }): Promise<ExecutorResult> => {
    let outcome: 'failed' | 'must-resume' | 'lease-lost' = 'must-resume';
    if (permit) outcome = await failAuthorizationOperationBeforeStart(crowi, handle.operation, token, permit, async () => ({ kind: 'absent' }), { code });
    if (outcome === 'must-resume') outcome = await failAuthorizationOperationAfterConflict(crowi, handle.id, token, inspectPolicyIntentEvidence, { code });
    if (outcome === 'failed') return { outcome: 'failed', details: details ?? null };
    return { outcome: outcome === 'lease-lost' ? 'lease-lost' : 'pending', details: null };
  };
  const planned = readPlanContext(operation.intent) !== null;
  const finish = async (): Promise<ExecutorResult> => {
    if (planned && !isRecord(handle.progress.restoreReceipt)) {
      const recorded = await advanceOperationProgress(handle, { restoreReceipt: replaceReceipt(handle, edit) });
      if (recorded === 'lease-lost') return { outcome: 'lease-lost', details: null };
    }
    const history = await recordReplacement(handle, edit);
    if (history !== 'done') return { outcome: history === 'lease-lost' ? 'lease-lost' : 'pending', details: null };
    const settled = await settleOperationFromEvidence(handle, context, inspectPolicyIntentEvidence, {
      preparedOnly: 'resume',
      results: pagePolicyResults(handle, edit),
    });
    if (settled.kind === 'succeeded') return { outcome: 'completed', details: null };
    if (settled.kind === 'failed') return { outcome: 'failed', details: null };
    return { outcome: settled.kind === 'lease-lost' ? 'lease-lost' : 'pending', details: null };
  };

  // A plan operation takes nothing before its post-acceptance validation has passed; a raw one goes straight on.
  const gate = await runPlanValidationGate(handle, { permit, inspector: inspectPolicyIntentEvidence });
  if (gate.kind === 'failed') return { outcome: 'failed', details: null };
  if (gate.kind === 'pending') return { outcome: 'pending', details: null };
  if (gate.kind === 'lease-lost') return { outcome: 'lease-lost', details: null };

  const evidence = permit ? { kind: 'absent' as const } : await inspectPolicyIntentEvidence(crowi, operation);
  if (evidence.kind === 'applied-current' || evidence.kind === 'applied-superseded') return finish();

  const userHome = operation.command === USER_HOME_COMMAND;
  if (userHome) {
    const page = await loadRawPageVersionEvidence(crowi, edit.pageId);
    const owner = page ? await resolveUserHomeOwner(crowi, page.path) : null;
    if (!owner?.equals(edit.actorId)) return fail('policy-revision-stale');
  }
  const validation =
    (userHome || edit.preserve) && edit.ownerId
      ? await validateUserHomeBindings(crowi, edit.bindings, edit.ownerId)
      : await validatePageAccessBindings(crowi, edit.bindings, { ownerId: edit.ownerId });
  if (validation.kind !== 'ok') return fail('validation-error');
  if (permit) consumeFreshStartPermit(permit);
  if ((await renewOperation(handle)) === 'lease-lost') return { outcome: 'lease-lost', details: null };
  const snapshot = await createSnapshot(crowi, {
    policyId: edit.policyId,
    policyRevision: edit.policyRevision,
    ownerOperationId: handle.id,
    expectedHeadRevision: edit.expectedHeadRevision,
    bindings: validation.bindings,
    scope: { kind: 'page', anchorPageId: edit.pageId, publisher: userHome ? 'user-home' : { actorId: edit.actorId } },
    confirmation: snapshotConfirmation(edit.confirmation),
    followsDefault: edit.followsDefault,
  });
  if (snapshot.kind === 'destructive-confirmation-required') {
    // The terminal result keeps only the failure code, so a plan's missing self-loss acknowledgement is told apart from
    // the manager-less case by the code itself.
    const code = planned && snapshot.reason === 'caller-loses-manage' ? 'caller-loses-manage' : 'destructive-confirmation-required';
    return fail(code, { digest: snapshot.digest, reason: snapshot.reason });
  }
  if (snapshot.kind === 'conflict') return fail('policy-snapshot-conflict');

  if ((await renewOperation(handle)) === 'lease-lost') return { outcome: 'lease-lost', details: null };
  if (edit.expectedDefault && !(await defaultHeadUnmoved(crowi, edit.expectedDefault.policyId, edit.expectedDefault.headRevision))) {
    return fail('policy-revision-stale');
  }
  const published = await runPolicyHeadStep(handle, { policyId: edit.policyId, expectedHeadRevision: edit.expectedHeadRevision, ref: snapshot.ref });
  switch (published.kind) {
    case 'published':
    case 'applied-superseded':
      return finish();
    case 'stale-prepared':
      return fail('policy-revision-stale');
    case 'invalid-snapshot':
      return fail('policy-snapshot-invalid');
    case 'recovery-required':
      return { outcome: 'pending', details: null };
    case 'lease-lost':
      return { outcome: 'lease-lost', details: null };
  }
}

/** The resumer the dispatcher registers for page policy replacements (`policy-edit` under the page put command). */
export function createPagePolicyEditResumer(options: { ports?: AuthorizationOperationPorts } = {}): AuthorizationOperationResumer {
  const inspect: DurableIntentEvidenceInspector = inspectPolicyIntentEvidence;
  return {
    inspectDurableIntentEvidence: inspect,
    async resume(crowi, operation, token, context) {
      const effective = context ?? { ports: options.ports ?? createDefaultAuthorizationPorts(), portNotRegistered: () => undefined };
      return (await executePagePolicyEdit(crowi, operation, token, effective, null)).outcome;
    },
  };
}

/**
 * Add the owner's `manage` to one anchor under a user page, as a system write on the owner's behalf. Identified by the
 * anchor, the head it was read at and the Page's generation, so a repeated call reaches the operation it already made.
 * `failed` is a settled refusal a repeated call would only replay, or an operation only a person can move on; one
 * caused by someone else's concurrent change is `unfinished`, since the head has moved and the next call is a new
 * operation.
 */
export async function runUserHomePolicyEdit(
  crowi: Crowi,
  input: {
    pageId: Types.ObjectId;
    ownerId: Types.ObjectId;
    head: PolicySnapshotHead;
    accessGeneration: number;
    bindings: readonly UnvalidatedBinding[];
  },
): Promise<'done' | 'failed' | 'unfinished'> {
  const ownerHex = objectIdHex(input.ownerId);
  const policyHex = objectIdHex(input.head._id);
  const identity = sha256Hex(JSON.stringify([objectIdHex(input.pageId), input.head.headRevision, input.accessGeneration]));
  const outcome = await startOperation(
    crowi,
    { pageId: input.pageId, actorId: input.ownerId, idempotencyKey: identity, action: { kind: 'put', bindings: [], expectedRevision: '' } },
    {
      kind: 'policy-edit',
      command: USER_HOME_COMMAND,
      fingerprint: identity,
      intent: {
        version: 1,
        mode: 'replace',
        policy: {
          policyId: policyHex,
          policyRevision: objectIdHex(new Types.ObjectId()),
          expectedHeadRevision: input.head.headRevision,
          ownerId: ownerHex,
          preserve: true,
        },
        bindings: input.bindings.map(storedBinding),
        confirmation: { destructive: false },
        anchor: { pageId: objectIdHex(input.pageId), actorId: ownerHex, source: 'system' },
        audit: null,
        invalidation: { kind: 'policy', policyId: policyHex },
      },
    },
  );
  switch (outcome.outcome) {
    case 'applied':
    case 'applied-then-superseded':
      return 'done';
    case 'failed':
      return outcome.code === 'policy-revision-stale' ? 'unfinished' : 'failed';
    case 'invalid-request':
    case 'idempotency-conflict':
    case 'internal-error':
      return 'failed';
    case 'busy':
    case 'pending': {
      const held = await readAuthorizationOperationPrimary(crowi, new Types.ObjectId(outcome.operationId));
      return held && isHeldForPerson(held) ? 'failed' : 'unfinished';
    }
    default:
      return 'unfinished';
  }
}
