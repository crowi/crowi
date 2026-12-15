/**
 * `access.changePlans` — permission-change plans over HTTP. A token previews a command, stores it as a plan and reads
 * the plan's state; approving and running a plan is not a route of this module. Every answer, success or refusal,
 * leaves through `respondToAccessChangeOutcome`, and every handler body runs inside `guardAccessChangeRequest`, so an
 * unexpected failure is logged by name and ids only and answered with a fixed 500.
 */
import { applyAccessChangePlanRoute, createAccessChangePlanRoute, getAccessChangePlanRoute, previewAccessChangeRoute, type Scope } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import {
  AccessChangeRefusal,
  type AccessChangeRefusalCode,
  type AccessChangePrincipal,
  applyAccessChangeRequest,
  checkAccessChangeCommandShape,
  missingAccessChangeScope,
  previewAccessChange,
  proposeAccessChange,
  readAccessChangeStatus,
} from 'src/service/page-access/access-change-plans';
import { createLogger } from 'src/util/logger';
import { createRateLimiter, type RateLimiter } from 'src/util/rate-limit';
import { resolveRedisKeyspaceIfEnabled } from 'src/util/redis-keyspace';
import type { CrowiHonoBindings } from '../app';
import { AUTH_REQUIRED_BODY } from '../middleware/auth';

const logger = () => createLogger('crowi:hono:handlers:access-change-plans');

const REQUEST_BODY_LIMIT_BYTES = 128 * 1024;
const PROPOSAL_RATE = { limit: 10, windowMs: 60_000 } as const;
const STATUS_RATE = { limit: 60, windowMs: 60_000 } as const;

const MESSAGES: Record<AccessChangeRefusalCode, string> = {
  VALIDATION_ERROR: 'Request validation failed',
  AUTHENTICATION_REQUIRED: 'Authentication required',
  USER_REGISTERED: 'The account is not active',
  USER_SUSPENDED: 'The account is suspended',
  USER_INVITED: 'The account is not active',
  INSUFFICIENT_SCOPE: 'The token lacks a scope this action needs',
  ADMIN_REQUIRED: 'Admin permission required',
  PAGE_NOT_GRANTED: 'Page is not granted for the user',
  WEB_APPROVAL_REQUIRED: 'This action needs an approval from a Web session',
  PAGE_NOT_FOUND: 'Page not found',
  NOT_FOUND: 'Not found',
  OPERATION_NOT_FOUND: 'Operation not found',
  APPROVAL_REQUIRED: 'The plan is waiting for an approval in the Web',
  PLAN_STALE: 'The plan no longer matches the current state',
  PLAN_EXPIRED: 'The plan has expired',
  PLAN_REJECTED: 'The plan was rejected',
  REVIEW_STALE: 'The review is out of date',
  IDEMPOTENCY_KEY_CONFLICT: 'This Idempotency-Key was already used for a different request',
  ROOT_PAGE_FOLLOWS_DEFAULT: 'The top page follows the wiki-wide default and cannot hold its own policy',
  RESTORE_CONFLICT: 'The change cannot be restored in the current state',
  AUTHORIZATION_OPERATION_IN_PROGRESS: 'Another change to this item is still in progress',
  POLICY_MODEL_REQUIRED: 'Page access policies are not in effect on this server yet',
  REQUEST_TOO_LARGE: 'The request body is too large',
  NO_ACTIONABLE_MANAGER: 'The change would leave nobody able to manage',
  IMPACT_INCOMPLETE: 'The impact of the change could not be determined',
  NO_CHANGES: 'The change does not change anything',
  RESTORE_UNAVAILABLE: 'The change cannot be restored',
  PLAN_LIMIT_EXCEEDED: 'Too many plans are waiting for an approval',
  RATE_LIMITED: 'Too many requests',
  IMPACT_BUSY: 'The impact evaluation is busy; try again shortly',
  AUTHORIZATION_UNAVAILABLE: 'Authorization is temporarily unavailable',
  DESTRUCTIVE_CONFIRMATION_REQUIRED: 'Confirm the effect on link sharing',
};

const INTERNAL_ERROR_ENVELOPE = { error: { code: 'INTERNAL_ERROR' as const, message: 'Internal server error' } };

const secondsUntil = (iso: unknown): number => {
  const at = typeof iso === 'string' ? Date.parse(iso) : Number.NaN;
  return Number.isNaN(at) ? 1 : Math.max(1, Math.ceil((at - Date.now()) / 1000));
};

/**
 * One answer for every outcome of a plan route. A refusal is the envelope with its fixed status (and the
 * `Retry-After` / `WWW-Authenticate` header its code calls for); anything else is the success body.
 */
export function respondToAccessChangeOutcome(c: Context, outcome: unknown, successStatus: 200 | 201 | 202): Response {
  if (!(outcome instanceof AccessChangeRefusal)) return c.json(outcome as never, successStatus);
  const { code, details, status } = outcome;
  if (code === 'RATE_LIMITED' || code === 'PLAN_LIMIT_EXCEEDED' || code === 'AUTHORIZATION_OPERATION_IN_PROGRESS') {
    c.header('Retry-After', String(secondsUntil(details?.retryAt)));
  } else if (code === 'IMPACT_BUSY') {
    c.header('Retry-After', '2');
  } else if (code === 'INSUFFICIENT_SCOPE' && typeof details?.requiredScope === 'string') {
    c.header('WWW-Authenticate', `Bearer error="insufficient_scope", scope="${details.requiredScope}"`);
  }
  return c.json({ error: { code, message: MESSAGES[code], ...(details ? { details } : {}) } } as never, status);
}

/**
 * Run a handler body so that nothing it throws reaches the app-wide error handler, which logs the whole error. Only
 * the error's name and the ids of the request are recorded.
 */
export async function guardAccessChangeRequest(
  c: Context,
  ids: { planId?: string; operationId?: string; targetId?: string },
  run: () => Promise<Response>,
): Promise<Response> {
  try {
    return await run();
  } catch (err) {
    logger().warn('access change plan request failed', { errorName: err instanceof Error ? err.name : 'unknown', ...ids });
    return c.json(INTERNAL_ERROR_ENVELOPE, 500);
  }
}

const limiterFor = (cache: WeakMap<Crowi, RateLimiter>, name: string, rate: { limit: number; windowMs: number }, crowi: Crowi): RateLimiter => {
  let limiter = cache.get(crowi);
  if (!limiter) {
    limiter = createRateLimiter({ name, ...rate, redisClient: crowi.redis ?? null, keyspace: resolveRedisKeyspaceIfEnabled(crowi) });
    cache.set(crowi, limiter);
  }
  return limiter;
};

const proposalLimiters = new WeakMap<Crowi, RateLimiter>();
const statusLimiters = new WeakMap<Crowi, RateLimiter>();

/** The 10-per-minute budget preview / create share with every other proposing route; one limiter per crowi so the budget is one. */
export const accessChangeProposalRateLimiter = (crowi: Crowi): RateLimiter => limiterFor(proposalLimiters, 'access-change-propose', PROPOSAL_RATE, crowi);

const statusRateLimiter = (crowi: Crowi): RateLimiter => limiterFor(statusLimiters, 'access-change-status', STATUS_RATE, crowi);

/** Spend one hit of `limiter`; a refusal carries the time the window reopens. */
async function hit(limiter: RateLimiter, userId: Types.ObjectId): Promise<AccessChangeRefusal | null> {
  const result = await limiter.hit(String(userId));
  if (result.allowed) return null;
  return new AccessChangeRefusal('RATE_LIMITED', { retryAt: new Date(Date.now() + result.retryAfterSeconds * 1000).toISOString() });
}

/** The caller as the services know it, or `null` when no auth context was set (an apply-order bug, answered 401). */
export function principalOf(c: Context<CrowiHonoBindings>): AccessChangePrincipal | null {
  const user = c.get('user');
  const context = c.get('authContext');
  const scopes = c.get('authScopes');
  if (!user || !context || !scopes) return null;
  return {
    userId: user._id as Types.ObjectId,
    admin: user.admin === true,
    scopes,
    credential: {
      kind: context.kind,
      ...(context.kind === 'pat' ? { tokenId: context.tokenId } : {}),
      ...(context.kind === 'oauth' ? { clientId: context.clientId } : {}),
      scopes: [...scopes].sort(),
    },
  };
}

export const registerAccessChangePlanRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  // Registered ahead of the routes so an oversized body is refused before it is parsed or validated.
  const limit = bodyLimit({
    maxSize: REQUEST_BODY_LIMIT_BYTES,
    onError: (c) => respondToAccessChangeOutcome(c, new AccessChangeRefusal('REQUEST_TOO_LARGE'), 200),
  });
  app.use('/access-change-plans', limit);
  app.use('/access-change-plans/*', limit);

  const proposalLimiter = accessChangeProposalRateLimiter(crowi);
  const unauthenticated = (c: Context) => c.json(AUTH_REQUIRED_BODY, 401);

  /** The shared front of preview and create: shape, scope, then the one proposal budget. */
  const admitProposal = async (principal: AccessChangePrincipal, command: Parameters<typeof checkAccessChangeCommandShape>[0]) => {
    const shape = checkAccessChangeCommandShape(command);
    if (shape) return shape;
    const missing = missingAccessChangeScope(command.kind, principal.scopes);
    if (missing) return new AccessChangeRefusal('INSUFFICIENT_SCOPE', { requiredScope: missing satisfies Scope });
    return hit(proposalLimiter, principal.userId);
  };

  return app
    .openapi(
      previewAccessChangeRoute,
      async (c) =>
        (await guardAccessChangeRequest(c, {}, async () => {
          const principal = principalOf(c);
          if (!principal) return unauthenticated(c);
          const body = c.req.valid('json');
          const refused = await admitProposal(principal, body.command);
          if (refused) return respondToAccessChangeOutcome(c, refused, 200);
          return respondToAccessChangeOutcome(c, await previewAccessChange(crowi, principal, body), 200);
        })) as never,
    )
    .openapi(
      createAccessChangePlanRoute,
      async (c) =>
        (await guardAccessChangeRequest(c, {}, async () => {
          const principal = principalOf(c);
          if (!principal) return unauthenticated(c);
          const body = c.req.valid('json');
          const creationKey = c.req.valid('header')['idempotency-key'];
          const refused = await admitProposal(principal, body.command);
          if (refused) return respondToAccessChangeOutcome(c, refused, 201);
          const outcome = await proposeAccessChange(crowi, principal, body, creationKey);
          return respondToAccessChangeOutcome(c, outcome, !(outcome instanceof AccessChangeRefusal) && outcome.replay ? 200 : 201);
        })) as never,
    )
    .openapi(
      getAccessChangePlanRoute,
      async (c) =>
        (await guardAccessChangeRequest(c, { planId: c.req.param('planId') }, async () => {
          const principal = principalOf(c);
          if (!principal) return unauthenticated(c);
          const limited = await hit(statusRateLimiter(crowi), principal.userId);
          if (limited) return respondToAccessChangeOutcome(c, limited, 200);
          return respondToAccessChangeOutcome(c, await readAccessChangeStatus(crowi, principal, c.req.valid('param').planId), 200);
        })) as never,
    )
    .openapi(
      applyAccessChangePlanRoute,
      async (c) =>
        (await guardAccessChangeRequest(c, { planId: c.req.param('planId') }, async () => {
          const principal = principalOf(c);
          if (!principal) return unauthenticated(c);
          const limited = await hit(statusRateLimiter(crowi), principal.userId);
          if (limited) return respondToAccessChangeOutcome(c, limited, 200);
          const outcome = await applyAccessChangeRequest(crowi, principal, c.req.valid('param').planId);
          return respondToAccessChangeOutcome(c, outcome, !(outcome instanceof AccessChangeRefusal) && outcome.state === 'executing' ? 202 : 200);
        })) as never,
    );
};
