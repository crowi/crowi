/**
 * `page.access` — a Page's access policy over HTTP: the summary, the policy read, the Pages that follow it, and the
 * two writes that set or remove the Page's own policy.
 *
 * Auth rides on the `/pages/*` JWT apply the revision handler installs; scopes are attached per route. The writes
 * are one call into `writePageAccessPolicyCommand`, which owns authorization, validation, the comparison against
 * the state the caller read, the operation and everything it writes. This module only shapes requests and maps
 * outcomes; it writes nothing itself.
 *
 * The reads decide READ (then MANAGE for the affected Pages and the policy's write fields) on one model snapshot and
 * build their DTO from the policy head that snapshot captured. The Page's current state is read again before the bindings and before the response; if
 * it no longer matches the snapshot the request answers `409 POLICY_REVISION_STALE` instead of mixing in a later
 * head.
 */
import {
  checkPageAccessRoute,
  getPageAccessAffectedPagesRoute,
  getPageAccessOperationRoute,
  getPageAccessPolicyRoute,
  getPageAccessSummaryRoute,
  getPageLinkClaimantsRoute,
  getPageLinkShareRoute,
  PAGE_OPERATION_REQUIREMENTS,
  type PageAccessCheck,
  type PageAccessInheritedPolicy,
  type PageAccessPolicy,
  regeneratePageLinkShareRoute,
  removePageAccessPolicyRoute,
  replacePageAccessPolicyRoute,
  revokePageLinkClaimRoute,
} from '@crowi/api-contract';
import type { Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { type CanonicalPageAccessBinding, objectIdHex } from 'src/models/page-access-canonical';
import type { PolicySnapshotHead } from 'src/models/page-access-policy';
import { GRANT_RESTRICTED } from 'src/models/page-grants';
import { compareLevel } from 'src/models/page-permission-level';
import { readPrincipalNames } from 'src/service/page-access/active-roles';
import { createAdminAuthorizationDispatcher } from 'src/service/page-access/admin-operations';
import { readAffectedPages } from 'src/service/page-access/affected-pages';
import {
  type PageAccessPolicyAction,
  type PageAccessPolicyCommandOutcome,
  type PageAccessPolicyState,
  readPageAccessPolicyState,
  readRemovalLanding,
  writePageAccessPolicyCommand,
} from 'src/service/page-access/anchor-ops';
import { isTopPagePath, readVerifiedBindings } from 'src/service/page-access/anchor-resolver';
import { loadLivePageEvidence, readInheritedFrom } from 'src/service/page-access/inherited-from';
import {
  type LinkShareAccess,
  type LinkShareKeyOutcome,
  type PageLinkClaimantsOutcome,
  type RevokePageLinkClaimOutcome,
  readPageLinkClaimants,
  readPageLinkShareKey,
  regeneratePageLinkShare,
  revokePageLinkClaim,
} from 'src/service/page-access/link-share';
import { readPageAccessOperationProgress } from 'src/service/page-access/page-access-operation-progress';
import { snapshotOfEvidence } from 'src/service/page-authorization';
import { decisionEvidenceKey, operationEligibility, readActiveUserPrimary, readRequestAuthority } from 'src/service/page-authorization-evaluator';
import { authorizePageAccessView, authorizePageRead, evaluatePageAccessLevel, type PageAccessViewAuthorization } from 'src/service/page-authorization-read';
import { type CallerAccessCredential, projectCallerAccess } from 'src/service/page-caller-access';
import { toPageHistoryEventSource } from 'src/service/page-history/page-event-command';
import { createLogger } from 'src/util/logger';
import type { CrowiHonoBindings, CrowiRouteApp } from '../app';
import { AUTH_REQUIRED_BODY } from '../middleware/auth';
import { applyScope } from '../middleware/require-scope';
import { refuseUnlessRolesReader } from './_helpers/access-read-gate';
import { errorBody, internalError, publicCodeOf, readIdempotencyKey, reply, validationError } from './_helpers/admin-authorization';
import { callerCredentialOf } from './_helpers/caller-credential';
import { PAGE_NOT_FOUND_BODY, USER_NOT_FOUND_BODY } from './_helpers/errors';
import { prefersAsyncResponse, respondWithinBudget } from './_helpers/respond-within-budget';
import { isWebSession } from './federated-auth';
import { PAGE_NOT_GRANTED_BODY } from './page-hierarchy-responses';

const logger = () => createLogger('crowi:hono:handlers:page-access');

/** R-4: the deployment still decides with legacy authority, so a policy can be neither read for editing nor written. */
const POLICY_MODEL_REQUIRED_BODY = {
  error: { code: 'POLICY_MODEL_REQUIRED' as const, message: 'Page access policies are not in effect on this server yet' as const },
};

const LEGACY_SUMMARY = {
  authorityMode: 'legacy' as const,
  accountLevel: null,
  operations: null,
  effectiveLevel: null,
  canManage: false as const,
  policyState: null,
  inheritedFrom: null,
  linkClaimantEnabled: null,
};

type AllowedView = Extract<PageAccessViewAuthorization, { kind: 'allowed' }>;

const bindingToWire = (binding: CanonicalPageAccessBinding) => ({
  principalType: binding.principalType,
  principalId: binding.principalId,
  level: binding.level,
});

/** What a stale or broken read answers: a `409` the caller resolves by reading again, or the not-found every hidden Page answers. */
class ViewRefusal extends Error {
  constructor(readonly status: 404 | 409) {
    super('page access view refused');
  }
}

const notFound = (): never => {
  throw new ViewRefusal(404);
};
const stale = (): never => {
  throw new ViewRefusal(409);
};

/** The head a Page's decision rests on: its own policy when it is an anchor, the one it points at otherwise. */
const headOfState = (state: PageAccessPolicyState): PolicySnapshotHead => {
  if (state.kind === 'explicit') return state.own;
  return state.overlay?.policy ?? state.effective;
};

/** The identity a state is told to the caller under: the root's for a composed default, the snapshot's head otherwise. */
const reportedHead = (state: PageAccessPolicyState, view: AllowedView): PolicySnapshotHead =>
  state.kind === 'inherited' && state.overlay ? state.effective : view.head;

const inheritedAnchorOf = (state: PageAccessPolicyState, view: AllowedView): Types.ObjectId | null =>
  state.kind === 'inherited' && state.overlay ? null : view.head.anchorPageId;

const sameHead = (a: PolicySnapshotHead, b: PolicySnapshotHead): boolean =>
  a._id.equals(b._id) && a.headRevision === b.headRevision && a.authorizationEpoch === b.authorizationEpoch;

/**
 * Whether the Page's current state is still the one the snapshot decided on: the same decision inputs (pointer,
 * generation, no marker, ...), pointing at the captured head at the same revision and epoch.
 */
function restsOnView(view: AllowedView, state: PageAccessPolicyState): boolean {
  const page = state.page;
  return (
    page.accessPolicyTransition === null &&
    page.effectiveAccessPolicyId !== null &&
    page.effectiveAccessPolicyId.equals(view.head._id) &&
    decisionEvidenceKey(page) === decisionEvidenceKey(view.pageEvidence) &&
    sameHead(headOfState(state), view.head)
  );
}

/** The state read right before the DTO's bindings and again right before the response; both must rest on the snapshot. */
async function readRestingState(crowi: Crowi, pageId: Types.ObjectId, view: AllowedView): Promise<PageAccessPolicyState> {
  const state = await readPageAccessPolicyState(crowi, pageId);
  if (!state) return notFound();
  if (!restsOnView(view, state)) return stale();
  return state;
}

/** READ (and the levels above it) on one snapshot, or why not: `forbidden` when the Page is readable but not at this level, `hidden` when it is not visible at all or a pending operation holds it. */
export async function readPageAccessViewOutcome(crowi: Crowi, pageId: Types.ObjectId, actorId: Types.ObjectId): Promise<AllowedView | 'forbidden' | 'hidden'> {
  const page = await loadLivePageEvidence(crowi, pageId);
  if (!page) return 'hidden';
  const view = await authorizePageAccessView(crowi, page, actorId);
  if (view.kind === 'allowed') return view;
  return view.decision === 'deny-forbidden' ? 'forbidden' : 'hidden';
}

/** `readPageAccessViewOutcome`, with a hidden Page answered by the not-found every hidden Page gets. */
export async function readPageAccessView(crowi: Crowi, pageId: Types.ObjectId, actorId: Types.ObjectId): Promise<AllowedView | 'forbidden'> {
  const outcome = await readPageAccessViewOutcome(crowi, pageId, actorId);
  return outcome === 'hidden' ? notFound() : outcome;
}

/**
 * The caller's own access on the snapshot the view decided: the account level the view holds, projected through this
 * request's credential. `canManage` stays the view's raw manage and is never narrowed by it.
 */
const callerAccessOf = (view: AllowedView, path: string, credential: CallerAccessCredential) =>
  projectCallerAccess({
    accountLevel: view.effectiveLevel,
    credential,
    eligibility: operationEligibility(view.pageEvidence, path, view.actorId, 'live'),
  });

async function buildSummary(crowi: Crowi, pageId: Types.ObjectId, actorId: Types.ObjectId, credential: CallerAccessCredential) {
  if (readRequestAuthority(crowi).mode !== 'model') {
    // Legacy authority: the reader is told only that they read the Page and that the legacy visibility applies.
    const page = await loadLivePageEvidence(crowi, pageId);
    if (!page) return notFound();
    const decision = await authorizePageRead(crowi, snapshotOfEvidence(page), actorId, 'read', { lifecycle: 'live' });
    return decision === 'allow' ? LEGACY_SUMMARY : notFound();
  }
  const view = await readPageAccessView(crowi, pageId, actorId);
  if (view === 'forbidden') return notFound();
  const state = await readRestingState(crowi, pageId, view);
  const bindings = await readVerifiedBindings(crowi, view.head);
  if (!bindings) return notFound();
  const inheritedFrom = state.kind === 'explicit' ? null : await readInheritedFrom(crowi, inheritedAnchorOf(state, view), actorId);
  await readRestingState(crowi, pageId, view);
  const access = callerAccessOf(view, state.page.path, credential);
  return {
    authorityMode: 'model' as const,
    accountLevel: access.accountLevel,
    effectiveLevel: access.effectiveLevel,
    operations: access.operations,
    canManage: view.canManage,
    policyState: state.kind,
    inheritedFrom,
    linkClaimantEnabled: bindings.some((binding) => binding.principalType === 'linkClaimant' && compareLevel(binding.level, 'read') >= 0),
    ownPolicyAllowed: !isTopPagePath(state.page.path),
  };
}

/**
 * A user's level on a Page, explained by the caller's own view of it: the caller must read the Page (otherwise 404),
 * `inheritedFrom` shows only the ancestor paths the caller may read, and another user is evaluated from their own
 * current state on the snapshot the caller read. Returns a response body for a refusal the handler passes through.
 */
async function buildCheck(crowi: Crowi, pageId: Types.ObjectId, callerId: Types.ObjectId, targetId: Types.ObjectId, credential: CallerAccessCredential) {
  const view = await readPageAccessView(crowi, pageId, callerId);
  if (view === 'forbidden') return notFound();
  const state = await readRestingState(crowi, pageId, view);
  const inheritedFrom = state.kind === 'explicit' ? null : await readInheritedFrom(crowi, inheritedAnchorOf(state, view), callerId);

  let level: Pick<PageAccessCheck, 'evaluation' | 'accountLevel' | 'effectiveLevel' | 'operations' | 'canManage'>;
  if (targetId.equals(callerId)) {
    const access = callerAccessOf(view, state.page.path, credential);
    level = {
      evaluation: 'caller-credential',
      accountLevel: access.accountLevel,
      effectiveLevel: access.effectiveLevel,
      operations: access.operations,
      canManage: view.canManage,
    };
  } else {
    if (!(await readActiveUserPrimary(crowi, targetId))) return 'user-not-found' as const;
    const evaluation = await evaluatePageAccessLevel(crowi, view, targetId);
    if (evaluation.kind === 'actor-unavailable') return 'user-not-found' as const;
    if (evaluation.kind !== 'ok') return stale();
    // Another account's own result: no credential of theirs is involved, so no operations are stated.
    level = {
      evaluation: 'target-account',
      accountLevel: evaluation.effectiveLevel,
      effectiveLevel: evaluation.effectiveLevel,
      operations: null,
      canManage: evaluation.canManage,
    };
  }

  await readRestingState(crowi, pageId, view);
  return {
    pageId: objectIdHex(pageId),
    userId: objectIdHex(targetId),
    policyState: state.kind,
    inheritedFrom,
    ...level,
  };
}

/** The policy a removal lands on and its confirmation digests, resolved with the Page itself ignored. */
async function readRemovalTarget(
  crowi: Crowi,
  page: { path: string },
  inherited: NonNullable<Extract<PageAccessPolicyState, { kind: 'explicit' }>['inherited']>,
  actorId: Types.ObjectId,
): Promise<PageAccessInheritedPolicy> {
  const landing = await readRemovalLanding(crowi, page, inherited);
  if (!landing || landing.head.headRevision === null) return notFound();
  return {
    policyId: objectIdHex(landing.head._id),
    headRevision: landing.head.headRevision,
    authorizationEpoch: landing.head.authorizationEpoch,
    inheritedFrom: await readInheritedFrom(crowi, landing.anchorPageId, actorId),
    bindings: landing.bindings.map(bindingToWire),
  };
}

/**
 * The policy any reader of the Page may see: who holds which level on it. A manager also reads what only an edit uses —
 * the own revision a write compares against, and the policy a removal would land on with the principals it names.
 */
async function buildPolicy(crowi: Crowi, pageId: Types.ObjectId, actorId: Types.ObjectId): Promise<PageAccessPolicy> {
  const view = await readPageAccessView(crowi, pageId, actorId);
  if (view === 'forbidden') return notFound();
  const state = await readRestingState(crowi, pageId, view);
  const bindings = await readVerifiedBindings(crowi, view.head);
  if (!bindings || view.head.headRevision === null) return notFound();

  const target = view.canManage && state.kind === 'explicit' ? (state.inherited ?? notFound()) : null;
  const inheritedPolicy = target ? await readRemovalTarget(crowi, state.page, target, actorId) : null;
  // Only the principals this policy (or, for its manager, its removal target) binds are named.
  const names = await readPrincipalNames(crowi, [...bindings, ...(inheritedPolicy?.bindings ?? [])]);
  if (!names) return notFound();

  const final = await readRestingState(crowi, pageId, view);
  if (target && !(final.kind === 'explicit' && final.inherited && sameHead(target.policy, final.inherited.policy))) return stale();
  const reported = reportedHead(state, view);
  if (state.kind === 'inherited' && !(final.kind === 'inherited' && sameHead(state.effective, final.effective))) return stale();
  if (reported.headRevision === null) return notFound();

  const shared = {
    policyState: state.kind,
    policyId: objectIdHex(reported._id),
    headRevision: reported.headRevision,
    authorizationEpoch: reported.authorizationEpoch,
    bindings: bindings.map(bindingToWire),
    ...names,
  };
  if (!view.canManage) return { view: 'reader', ...shared };
  return { view: 'manager', ...shared, expectedRevision: state.kind === 'explicit' ? view.head.headRevision : null, inheritedPolicy };
}

/**
 * What decides who manages a Page's share: its read (and MANAGE and current bindings) under model authority, or
 * its legacy visibility, where every reader holds full rights. A Page the caller does not read is not found.
 */
async function readLinkShareAccess(crowi: Crowi, pageId: Types.ObjectId, actorId: Types.ObjectId): Promise<LinkShareAccess | 'forbidden'> {
  if (readRequestAuthority(crowi).mode !== 'model') {
    const page = await loadLivePageEvidence(crowi, pageId);
    if (!page) return notFound();
    const decision = await authorizePageRead(crowi, snapshotOfEvidence(page), actorId, 'read', { lifecycle: 'live' });
    if (decision !== 'allow') return notFound();
    return { authority: 'legacy', canManage: page.grant === GRANT_RESTRICTED };
  }
  const view = await readPageAccessView(crowi, pageId, actorId);
  if (view === 'forbidden') return 'forbidden';
  const bindings = await readVerifiedBindings(crowi, view.head);
  if (!bindings) return notFound();
  return { authority: 'model', canManage: view.canManage, bindings };
}

const LINK_SHARE_DISABLED_BODY = { error: { code: 'LINK_SHARE_DISABLED' as const, message: 'Link sharing is not enabled on this page' } };

type LinkShareResult = LinkShareKeyOutcome | PageLinkClaimantsOutcome | RevokePageLinkClaimOutcome;

function respondToLinkShare(c: Context, result: LinkShareResult): never {
  switch (result.kind) {
    case 'ok': {
      const { kind: _kind, ...body } = result;
      return reply(c, body, 200);
    }
    case 'forbidden':
      return c.json(PAGE_NOT_GRANTED_BODY, 403) as never;
    case 'link-share-disabled':
      return reply(c, LINK_SHARE_DISABLED_BODY, 409);
    case 'policy-model-required':
      return c.json(POLICY_MODEL_REQUIRED_BODY, 409) as never;
    case 'in-progress':
      return reply(c, errorBody('AUTHORIZATION_OPERATION_IN_PROGRESS'), 409);
  }
}

/** E-1: one command outcome to its response. Authorization refusals carry nothing beyond the shared bodies. */
function respondToCommand(c: Context, outcome: PageAccessPolicyCommandOutcome): never {
  switch (outcome.outcome) {
    case 'applied':
    case 'applied-then-superseded':
      return reply(
        c,
        {
          operationId: outcome.operationId,
          outcome: outcome.outcome,
          action: outcome.action,
          policyId: outcome.policyId,
          policyRevision: outcome.policyRevision,
        },
        200,
      );
    case 'hidden':
    case 'not-found':
      return c.json(PAGE_NOT_FOUND_BODY, 404) as never;
    case 'forbidden':
      return c.json(PAGE_NOT_GRANTED_BODY, 403) as never;
    case 'pending':
      return reply(c, { operationId: outcome.operationId, outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' }, 202);
    case 'busy':
      return reply(
        c,
        errorBody('AUTHORIZATION_OPERATION_IN_PROGRESS', {
          ...(outcome.operationId ? { operationId: outcome.operationId } : {}),
          ...(outcome.retryAt ? { retryAt: outcome.retryAt } : {}),
        }),
        409,
      );
    case 'idempotency-conflict':
      return reply(c, errorBody('IDEMPOTENCY_KEY_CONFLICT'), 409);
    case 'link-claim-confirmation-required':
      return reply(c, errorBody('DESTRUCTIVE_CONFIRMATION_REQUIRED', { details: outcome.details }), 409);
    case 'link-claims-pending':
      return reply(c, errorBody('AUTHORIZATION_OPERATION_IN_PROGRESS'), 409);
    case 'invalid-request':
      if (outcome.bindingErrors) return validationError(c, ['bindings'], { bindingErrors: outcome.bindingErrors });
      if (outcome.code === 'link-claim-confirmation-digest') return validationError(c, ['linkClaimConfirmationDigest']);
      return validationError(c, outcome.code === 'confirmation-digest' ? ['confirmationDigest'] : []);
    case 'internal-error':
      return internalError(c);
    case 'failed': {
      if (outcome.code === 'policy-model-required') return c.json(POLICY_MODEL_REQUIRED_BODY, 409) as never;
      const code = publicCodeOf(outcome.code);
      if (!outcome.replay && code === 'DESTRUCTIVE_CONFIRMATION_REQUIRED' && outcome.digest && outcome.reason) {
        return reply(c, errorBody(code, { details: { digest: outcome.digest, reason: outcome.reason } }), 409);
      }
      return reply(c, errorBody(code), 409);
    }
  }
}

const runningBody = (operationId: string) => ({ operationId, outcome: 'running', code: 'AUTHORIZATION_OPERATION_RUNNING' });

/**
 * A token proposes a policy change as a plan; only a Web session writes the policy itself. Registered ahead of the
 * writes' scope guard so a token without the scope, or with a malformed body, is still told it needs a Web approval.
 */
const requireWebCredential = createMiddleware<CrowiHonoBindings>(async (c, next) => {
  if (!c.get('authContext')) return c.json(AUTH_REQUIRED_BODY, 401);
  if (!isWebSession(c)) return c.json(WEB_APPROVAL_REQUIRED_BODY, 403);
  await next();
});

const WEB_APPROVAL_REQUIRED_BODY = {
  error: { code: 'WEB_APPROVAL_REQUIRED' as const, message: 'A page access policy is changed from a Web session; propose it as an access change plan' },
};

export const registerPageAccessRoutes = (app: CrowiRouteApp, crowi: Crowi, options: { responseBudgetMs?: number } = {}) => {
  for (const route of [
    replacePageAccessPolicyRoute,
    removePageAccessPolicyRoute,
    getPageLinkShareRoute,
    regeneratePageLinkShareRoute,
    getPageLinkClaimantsRoute,
    revokePageLinkClaimRoute,
    getPageAccessOperationRoute,
  ]) {
    app.on(route.method, route.getRoutingPath(), requireWebCredential);
  }
  const { readContent, changePolicy } = PAGE_OPERATION_REQUIREMENTS;
  applyScope(app, getPageAccessSummaryRoute, readContent.scope);
  applyScope(app, getPageAccessPolicyRoute, readContent.scope);
  applyScope(app, getPageAccessAffectedPagesRoute, readContent.scope);
  applyScope(app, checkPageAccessRoute, readContent.scope);
  applyScope(app, getPageAccessOperationRoute, readContent.scope);
  applyScope(app, replacePageAccessPolicyRoute, changePolicy.scope);
  applyScope(app, removePageAccessPolicyRoute, changePolicy.scope);
  applyScope(app, getPageLinkShareRoute, readContent.scope);
  applyScope(app, getPageLinkClaimantsRoute, readContent.scope);
  applyScope(app, regeneratePageLinkShareRoute, changePolicy.scope);
  applyScope(app, revokePageLinkClaimRoute, changePolicy.scope);

  /** Run one request; a refused view becomes its response, anything unexpected a redacted 500 with the error's name and the Page id. */
  const guard = async (c: Context, pageId: string, run: () => Promise<never>): Promise<never> => {
    try {
      return await run();
    } catch (err) {
      if (err instanceof ViewRefusal) {
        return err.status === 404 ? (c.json(PAGE_NOT_FOUND_BODY, 404) as never) : reply(c, errorBody('POLICY_REVISION_STALE'), 409);
      }
      logger().warn('page access request failed', { errorName: err instanceof Error ? err.name : 'unknown', pageId });
      return internalError(c);
    }
  };

  /** One write: the R-4 gate first, then the command with the shared dispatcher and the request's edit channel. */
  const runCommand = (c: Context<CrowiHonoBindings>, pageId: string, action: PageAccessPolicyAction): Promise<never> =>
    guard(c, pageId, async () => {
      const key = readIdempotencyKey(c);
      if (!key) return validationError(c, ['idempotency-key']);
      if (readRequestAuthority(crowi).mode !== 'model') return c.json(POLICY_MODEL_REQUIRED_BODY, 409) as never;
      const prefersAsync = prefersAsyncResponse(c.req.header('prefer'));
      // Read now: the change can outlive the request, so nothing it runs may reach back into it.
      const input = {
        pageId: new Types.ObjectId(pageId),
        actorId: c.get('user')._id as Types.ObjectId,
        idempotencyKey: key,
        action,
        source: toPageHistoryEventSource(c.get('authContext')?.kind),
        dispatcher: createAdminAuthorizationDispatcher(crowi),
      };
      const waited = await respondWithinBudget(crowi, {
        prefersAsync,
        budgetMs: options.responseBudgetMs,
        run: (onAccepted) => writePageAccessPolicyCommand(crowi, { ...input, onAccepted }),
      });
      if (waited.kind === 'deferred') return reply(c, runningBody(waited.operationId), 202);
      // An accepted change that came back unfinished is completed later by the resume timer, so it is followed the same way.
      if (prefersAsync && waited.operationId && waited.result.outcome === 'pending') return reply(c, runningBody(waited.operationId), 202);
      return respondToCommand(c, waited.result);
    });

  /** One link-share request: decide who the caller is to the Page, then hand that to the service. */
  const runLinkShare = (
    c: Context<CrowiHonoBindings>,
    pageId: string,
    run: (input: { pageId: Types.ObjectId; actorId: Types.ObjectId; access: LinkShareAccess }) => Promise<LinkShareResult>,
  ): Promise<never> =>
    guard(c, pageId, async () => {
      const id = new Types.ObjectId(pageId);
      const actorId = c.get('user')._id as Types.ObjectId;
      const access = await readLinkShareAccess(crowi, id, actorId);
      if (access === 'forbidden') return c.json(PAGE_NOT_GRANTED_BODY, 403) as never;
      return respondToLinkShare(c, await run({ pageId: id, actorId, access }));
    });

  const confirmationOf = (body: {
    confirmDestructive?: boolean;
    confirmationDigest?: string;
    confirmationReason?: PageAccessPolicyAction['confirmationReason'];
    linkClaimConfirmationDigest?: string;
  }) => ({
    ...(body.confirmDestructive !== undefined ? { confirmDestructive: body.confirmDestructive } : {}),
    ...(body.confirmationDigest !== undefined ? { confirmationDigest: body.confirmationDigest } : {}),
    ...(body.confirmationReason !== undefined ? { confirmationReason: body.confirmationReason } : {}),
    ...(body.linkClaimConfirmationDigest !== undefined ? { linkClaimConfirmationDigest: body.linkClaimConfirmationDigest } : {}),
  });

  return app
    .openapi(getPageAccessSummaryRoute, async (c) => {
      const { pageId } = c.req.valid('param');
      return guard(c, pageId, async () =>
        reply(c, await buildSummary(crowi, new Types.ObjectId(pageId), c.get('user')._id as Types.ObjectId, callerCredentialOf(c)), 200),
      );
    })
    .openapi(getPageAccessPolicyRoute, async (c) => {
      const { pageId } = c.req.valid('param');
      return guard(c, pageId, async () => {
        if (readRequestAuthority(crowi).mode !== 'model') return c.json(POLICY_MODEL_REQUIRED_BODY, 409) as never;
        return reply(c, await buildPolicy(crowi, new Types.ObjectId(pageId), c.get('user')._id as Types.ObjectId), 200);
      });
    })
    .openapi(checkPageAccessRoute, async (c) => {
      const { pageId } = c.req.valid('param');
      const { userId } = c.req.valid('query');
      return guard(c, pageId, async () => {
        const callerId = c.get('user')._id as Types.ObjectId;
        const targetId = userId === undefined ? callerId : new Types.ObjectId(userId);
        if (!targetId.equals(callerId)) {
          const refusal = refuseUnlessRolesReader(c);
          if (refusal) return refusal as never;
        }
        if (readRequestAuthority(crowi).mode !== 'model') return c.json(POLICY_MODEL_REQUIRED_BODY, 409) as never;
        const check = await buildCheck(crowi, new Types.ObjectId(pageId), callerId, targetId, callerCredentialOf(c));
        if (check === 'user-not-found') return c.json(USER_NOT_FOUND_BODY, 404) as never;
        return reply(c, check, 200);
      });
    })
    .openapi(getPageAccessAffectedPagesRoute, async (c) => {
      const { pageId } = c.req.valid('param');
      return guard(c, pageId, async () => {
        if (readRequestAuthority(crowi).mode !== 'model') return c.json(POLICY_MODEL_REQUIRED_BODY, 409) as never;
        const actorId = c.get('user')._id as Types.ObjectId;
        // A management view: hidden is 404, readable without MANAGE is 403.
        const view = await readPageAccessView(crowi, new Types.ObjectId(pageId), actorId);
        if (view === 'forbidden' || !view.canManage) return c.json(PAGE_NOT_GRANTED_BODY, 403) as never;
        const page = await loadLivePageEvidence(crowi, view.pageEvidence.pageId);
        if (!page) return notFound();
        return reply(
          c,
          await readAffectedPages(crowi, { _id: page.pageId, path: page.path, effectiveAccessPolicyId: page.effectiveAccessPolicyId }, actorId),
          200,
        );
      });
    })
    .openapi(replacePageAccessPolicyRoute, async (c) => {
      const { pageId } = c.req.valid('param');
      const body = c.req.valid('json');
      // The bindings travel in the order and form the caller wrote; the command validates their meaning.
      const bindings = body.bindings.map((b) => ({ principalType: b.principalType, principalId: b.principalId, level: b.level }));
      const action: PageAccessPolicyAction =
        body.expectedRevision === null
          ? {
              kind: 'put',
              bindings,
              expectedRevision: null,
              expectedInheritedSource: { policyId: body.expectedInheritedSource.policyId, headRevision: body.expectedInheritedSource.headRevision },
              ...confirmationOf(body),
            }
          : { kind: 'put', bindings, expectedRevision: body.expectedRevision, ...confirmationOf(body) };
      return runCommand(c, pageId, action);
    })
    .openapi(getPageLinkShareRoute, async (c) => runLinkShare(c, c.req.valid('param').pageId, (input) => readPageLinkShareKey(crowi, input)))
    .openapi(regeneratePageLinkShareRoute, async (c) => runLinkShare(c, c.req.valid('param').pageId, (input) => regeneratePageLinkShare(crowi, input)))
    .openapi(getPageLinkClaimantsRoute, async (c) => runLinkShare(c, c.req.valid('param').pageId, (input) => readPageLinkClaimants(crowi, input)))
    .openapi(revokePageLinkClaimRoute, async (c) => {
      const { pageId, userId } = c.req.valid('param');
      return runLinkShare(c, pageId, (input) => revokePageLinkClaim(crowi, { ...input, userId: new Types.ObjectId(userId) }));
    })
    .openapi(getPageAccessOperationRoute, async (c) => {
      const { operationId } = c.req.valid('param');
      try {
        const progress = await readPageAccessOperationProgress(crowi, {
          operationId: new Types.ObjectId(operationId),
          actorId: c.get('user')._id as Types.ObjectId,
        });
        if (!progress) return reply(c, errorBody('NOT_FOUND'), 404);
        return reply(c, { ...progress, code: progress.code === null ? null : publicCodeOf(progress.code) }, 200);
      } catch (err) {
        logger().warn('page access operation read failed', { errorName: err instanceof Error ? err.name : 'unknown', operationId });
        return internalError(c);
      }
    })
    .openapi(removePageAccessPolicyRoute, async (c) => {
      const { pageId } = c.req.valid('param');
      const body = c.req.valid('json');
      return runCommand(c, pageId, {
        kind: 'delete',
        expectedRevision: body.expectedRevision,
        expectedInheritedSource: { policyId: body.expectedInheritedSource.policyId, headRevision: body.expectedInheritedSource.headRevision },
        ...confirmationOf(body),
      });
    });
};
