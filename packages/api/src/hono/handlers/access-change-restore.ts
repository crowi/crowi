/**
 * `access.changeRestore` — propose the reverse of a page-policy change a plan completed, as a new plan. The order of
 * the checks is the secrecy rule: nothing about an operation (that it exists, what it was, whether it changed) is
 * answered before the caller is shown to manage the page it changed. Every answer leaves through
 * `respondToAccessChangeOutcome` and the body runs inside `guardAccessChangeRequest`.
 */
import { createPolicyRestoreRoute, previewPolicyRestoreRoute } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import type { Context } from 'hono';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { type AccessChangePrincipal, AccessChangeRefusal, missingAccessChangeScope } from 'src/service/page-access/access-change-plans';
import { type RestoreSource, readRestoreSource } from 'src/service/page-access/access-change-restore';
import { createPolicyRestorePlan, previewPolicyRestore, resolvePolicyRestoreReplay } from 'src/service/page-access/access-change-restore-plans';
import { readRequestAuthority } from 'src/service/page-authorization-evaluator';
import type { CrowiHonoBindings } from '../app';
import { AUTH_REQUIRED_BODY } from '../middleware/auth';
import { accessChangeProposalRateLimiter, guardAccessChangeRequest, principalOf, respondToAccessChangeOutcome } from './access-change-plans';
import { readPageAccessViewOutcome } from './page-access';

export const registerAccessChangeRestoreRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(app: E, crowi: Crowi) => {
  const limiter = accessChangeProposalRateLimiter(crowi);

  /** Scope and authority; the first refusal, else null. */
  const front = (principal: AccessChangePrincipal): AccessChangeRefusal | null => {
    const missing = missingAccessChangeScope('page-policy.replace', principal.scopes);
    if (missing) return new AccessChangeRefusal('INSUFFICIENT_SCOPE', { requiredScope: missing });
    if (readRequestAuthority(crowi).mode !== 'model') return new AccessChangeRefusal('POLICY_MODEL_REQUIRED');
    return null;
  };

  /** The operation, shown only to a caller who can READ then MANAGE the page it changed; every other case is the same 404. */
  const manageableSource = async (principal: AccessChangePrincipal, operationId: string): Promise<RestoreSource | AccessChangeRefusal> => {
    const notFound = new AccessChangeRefusal('OPERATION_NOT_FOUND');
    const source = await readRestoreSource(crowi, operationId);
    if (!source) return notFound;
    const view = await readPageAccessViewOutcome(crowi, new Types.ObjectId(source.receipt.anchorPageId), principal.userId);
    if (view === 'hidden' || view === 'forbidden' || !view.canManage) return notFound;
    return source;
  };

  const spend = async (principal: AccessChangePrincipal): Promise<AccessChangeRefusal | null> => {
    const result = await limiter.hit(String(principal.userId));
    if (result.allowed) return null;
    return new AccessChangeRefusal('RATE_LIMITED', { retryAt: new Date(Date.now() + result.retryAfterSeconds * 1000).toISOString() });
  };

  const unauthenticated = (c: Context) => c.json(AUTH_REQUIRED_BODY, 401);

  return app
    .openapi(previewPolicyRestoreRoute, async (c) => {
      const { operationId } = c.req.valid('json');
      return (await guardAccessChangeRequest(c, { operationId }, async () => {
        const principal = principalOf(c);
        if (!principal) return unauthenticated(c);
        const refused = front(principal);
        if (refused) return respondToAccessChangeOutcome(c, refused, 200);
        const source = await manageableSource(principal, operationId);
        if (source instanceof AccessChangeRefusal) return respondToAccessChangeOutcome(c, source, 200);
        const limited = await spend(principal);
        if (limited) return respondToAccessChangeOutcome(c, limited, 200);
        return respondToAccessChangeOutcome(c, await previewPolicyRestore(crowi, principal, source), 200);
      })) as never;
    })
    .openapi(createPolicyRestoreRoute, async (c) => {
      const { operationId } = c.req.valid('json');
      const creationKey = c.req.valid('header')['idempotency-key'];
      return (await guardAccessChangeRequest(c, { operationId }, async () => {
        const principal = principalOf(c);
        if (!principal) return unauthenticated(c);
        const refused = front(principal);
        if (refused) return respondToAccessChangeOutcome(c, refused, 201);
        const replay = await resolvePolicyRestoreReplay(crowi, principal, operationId, creationKey);
        if (replay instanceof AccessChangeRefusal) return respondToAccessChangeOutcome(c, replay, 201);
        if (replay.kind === 'replay') return respondToAccessChangeOutcome(c, replay.plan, 200);
        const source = await manageableSource(principal, operationId);
        if (source instanceof AccessChangeRefusal) return respondToAccessChangeOutcome(c, source, 201);
        const limited = await spend(principal);
        if (limited) return respondToAccessChangeOutcome(c, limited, 201);
        const outcome = await createPolicyRestorePlan(crowi, principal, source, creationKey);
        return respondToAccessChangeOutcome(c, outcome, !(outcome instanceof AccessChangeRefusal) && outcome.replay ? 200 : 201);
      })) as never;
    });
};
