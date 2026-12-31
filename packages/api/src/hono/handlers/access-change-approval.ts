/**
 * `access.changeApproval` — the Web-session side of a permission-change plan: re-evaluate it for the approver
 * (review), approve it and run it through the existing command (approve / resume), or reject it. A token calls none of
 * these. Every answer leaves through `respondToAccessChangeOutcome` and every body runs inside
 * `guardAccessChangeRequest`, like the plan routes it extends.
 */
import { approveAccessChangePlanRoute, rejectAccessChangePlanRoute, resumeAccessChangePlanRoute, reviewAccessChangePlanRoute } from '@crowi/api-contract';
import type { Context } from 'hono';
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { AccessChangePlanDocument } from 'src/models/access-change-plan';
import { AccessChangeRefusal, loadVisiblePlan, readAccessChangeStatus, type AccessChangePrincipal } from 'src/service/page-access/access-change-plans';
import { approveAccessChange, rejectAccessChange, resumeAccessChangeExecution, reviewAccessChange } from 'src/service/page-access/access-change-approval';
import { createAdminAuthorizationDispatcher } from 'src/service/page-access/admin-operations';
import type { AuthorizationOperationDispatcher } from 'src/service/page-access/authorization-operations';
import { createRateLimiter, type RateLimiter } from 'src/util/rate-limit';
import { resolveRedisKeyspaceIfEnabled } from 'src/util/redis-keyspace';
import type { CrowiHonoBindings, CrowiRouteApp } from '../app';
import { AUTH_REQUIRED_BODY } from '../middleware/auth';
import { isWebSession } from './federated-auth';
import { prefersAsyncResponse, respondWithinBudget } from './_helpers/respond-within-budget';
import { guardAccessChangeRequest, principalOf, respondToAccessChangeOutcome } from './access-change-plans';

/** One limiter per Crowi instance, shared by every registration on it. */
const limiterPerCrowi = (name: string, rate: { limit: number; windowMs: number }): ((crowi: Crowi) => RateLimiter) => {
  const limiters = new WeakMap<Crowi, RateLimiter>();
  return (crowi) => {
    let limiter = limiters.get(crowi);
    if (!limiter) {
      limiter = createRateLimiter({ name, ...rate, redisClient: crowi.redis ?? null, keyspace: resolveRedisKeyspaceIfEnabled(crowi) });
      limiters.set(crowi, limiter);
    }
    return limiter;
  };
};

/** The 30-per-minute budget approve, resume and reject share. Reject sharing it with approve/resume is deliberate: the spec sets no separate budget for it. */
const executionRateLimiter = limiterPerCrowi('access-change-execute', { limit: 30, windowMs: 60_000 });

// Reviews have their own budget: the screen reviews on arrival and again on approval, so sharing the proposal budget
// would stop a person from approving a batch a token has just proposed.
export const accessChangeReviewRateLimiter = limiterPerCrowi('access-change-review', { limit: 30, windowMs: 60_000 });

async function hit(limiter: RateLimiter, userId: Types.ObjectId): Promise<AccessChangeRefusal | null> {
  const result = await limiter.hit(String(userId));
  if (result.allowed) return null;
  return new AccessChangeRefusal('RATE_LIMITED', { retryAt: new Date(Date.now() + result.retryAfterSeconds * 1000).toISOString() });
}

export const registerAccessChangeApprovalRoutes = (
  app: CrowiRouteApp,
  crowi: Crowi,
  dispatcher: AuthorizationOperationDispatcher = createAdminAuthorizationDispatcher(crowi),
  options: { responseBudgetMs?: number } = {},
) => {
  const reviewLimiter = accessChangeReviewRateLimiter(crowi);
  const executionLimiter = executionRateLimiter(crowi);

  /** Authentication, then the Web-session requirement, then the plan's visibility, then the rate budget. */
  const admit = async (
    c: Context<CrowiHonoBindings>,
    limiter: RateLimiter,
  ): Promise<{ principal: AccessChangePrincipal; plan: AccessChangePlanDocument } | Response> => {
    const principal = principalOf(c);
    if (!principal) return c.json(AUTH_REQUIRED_BODY, 401);
    if (!isWebSession(c)) return respondToAccessChangeOutcome(c, new AccessChangeRefusal('WEB_APPROVAL_REQUIRED'), 200);
    const plan = await loadVisiblePlan(crowi, principal, c.req.param('planId') ?? '');
    if (plan instanceof AccessChangeRefusal) return respondToAccessChangeOutcome(c, plan, 200);
    const limited = await hit(limiter, principal.userId);
    if (limited) return respondToAccessChangeOutcome(c, limited, 200);
    return { principal, plan };
  };

  const planStatus = (outcome: unknown): 200 | 202 =>
    !(outcome instanceof AccessChangeRefusal) && (outcome as { state?: string }).state === 'executing' ? 202 : 200;

  /** Run an approval or a retry; past the response budget, answer the running plan and let the run finish. */
  const execute = async (
    c: Context<CrowiHonoBindings>,
    admitted: { principal: AccessChangePrincipal; plan: AccessChangePlanDocument },
    run: (onAccepted: (operationId: string) => void) => ReturnType<typeof approveAccessChange>,
  ) => {
    const { principal, plan } = admitted;
    const prefersAsync = prefersAsyncResponse(c.req.header('prefer'));
    const waited = await respondWithinBudget(crowi, { prefersAsync, budgetMs: options.responseBudgetMs, run });
    const outcome = waited.kind === 'deferred' ? await readAccessChangeStatus(crowi, principal, String(plan._id)) : waited.result;
    return respondToAccessChangeOutcome(c, outcome, planStatus(outcome));
  };

  return app
    .openapi(
      reviewAccessChangePlanRoute,
      async (c) =>
        (await guardAccessChangeRequest(c, { planId: c.req.param('planId') }, async () => {
          const admitted = await admit(c, reviewLimiter);
          if (admitted instanceof Response) return admitted;
          const { principal, plan } = admitted;
          return respondToAccessChangeOutcome(c, await reviewAccessChange(crowi, principal, plan), 200);
        })) as never,
    )
    .openapi(
      approveAccessChangePlanRoute,
      async (c) =>
        (await guardAccessChangeRequest(c, { planId: c.req.param('planId') }, async () => {
          const admitted = await admit(c, executionLimiter);
          if (admitted instanceof Response) return admitted;
          const { principal, plan } = admitted;
          const body = c.req.valid('json');
          return execute(c, admitted, (onAccepted) => approveAccessChange(crowi, principal, plan, body, dispatcher, onAccepted));
        })) as never,
    )
    .openapi(
      resumeAccessChangePlanRoute,
      async (c) =>
        (await guardAccessChangeRequest(c, { planId: c.req.param('planId') }, async () => {
          const admitted = await admit(c, executionLimiter);
          if (admitted instanceof Response) return admitted;
          const { principal, plan } = admitted;
          return execute(c, admitted, (onAccepted) => resumeAccessChangeExecution(crowi, principal, plan, dispatcher, onAccepted));
        })) as never,
    )
    .openapi(
      rejectAccessChangePlanRoute,
      async (c) =>
        (await guardAccessChangeRequest(c, { planId: c.req.param('planId') }, async () => {
          const admitted = await admit(c, executionLimiter);
          if (admitted instanceof Response) return admitted;
          const { principal, plan } = admitted;
          return respondToAccessChangeOutcome(c, await rejectAccessChange(crowi, principal, plan, c.req.valid('json')), 200);
        })) as never,
    );
};
