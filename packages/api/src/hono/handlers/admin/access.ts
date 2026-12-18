/**
 * `admin.access` — the root policy, the administrators' audit trail, the recovery listing and the explicit
 * authorization sweep. The listing only reads; the sweep is the one route here that resumes operations,
 * and it runs the existing sweep with the admin dispatcher rather than any repair of its own. A recovery repair is
 * applied only by the stopped-maintenance CLI: here it is read by id, and the audit and invalidation it still owes for
 * a result it already stored are retried — never its domain.
 *
 * Auth: `createJwtAdminRequired(crowi)` on `/admin/access/*` and the bare `/admin/access` — web-session admins only.
 */
import { adminAccessRoutes } from '@crowi/api-contract';
import type { OpenAPIHono } from '@hono/zod-openapi';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import {
  type AuthorizationAuditEventEntry,
  decodeAuthorizationAuditCursor,
  encodeAuthorizationAuditCursor,
  readAuthorizationAuditEvents,
} from 'src/models/authorization-audit-event';
import { AuthorizationModelValidationError, SnapshotIntegrityError } from 'src/models/authorization-model-support';
import { type CanonicalPageAccessBinding, objectIdHex } from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { readPolicyByScope } from 'src/models/page-access-policy';
import { appendAdminActionAudit } from 'src/service/admin-action-audit';
import { readPrincipalNames, readUserNames } from 'src/service/page-access/active-roles';
import { createAdminAuthorizationDispatcher, runRootPolicyEdit } from 'src/service/page-access/admin-operations';
import { runAdminAuthorizationSweep } from 'src/service/page-access/admin-sweep';
import { type AuthorizationOperationDispatcher, AuthorizationSweepCursorError } from 'src/service/page-access/authorization-operations';
import { cancelHierarchyCreation, finishHierarchyCreation } from 'src/service/page-access/hierarchy-creation';
import { buildRecoveryReport } from 'src/service/page-access/recovery-inventory';
import { readRecoveryRepairResult, resumeRecoveryRepair } from 'src/service/page-access/recovery-repair';
import { createLogger } from 'src/util/logger';
import type { CrowiHonoBindings } from '../../app';
import { createJwtAdminRequired } from '../../middleware/admin';
import {
  adminOperationContext,
  createAdminGuard,
  errorBody,
  invalidFieldNames,
  isScopeMismatch,
  readIdempotencyKey,
  readLimit,
  readObjectId,
  reply,
  respondToOperation,
  scopeMismatch,
  validationError,
} from '../_helpers/admin-authorization';
import { PAGE_NOT_FOUND_BODY } from '../_helpers/errors';
import { creationCancelledBody, creationConflictBody, creationPendingBody, creationReceiptBody } from '../page-creation-responses';

const logger = () => createLogger('crowi:hono:handlers:admin:access');

const auditToWire = (entry: AuthorizationAuditEventEntry) => ({
  id: objectIdHex(entry.id),
  at: entry.at.toISOString(),
  actorId: objectIdHex(entry.actorId),
  kind: entry.kind,
  target: {
    ...(entry.target.roleId ? { roleId: objectIdHex(entry.target.roleId) } : {}),
    ...(entry.target.userId ? { userId: objectIdHex(entry.target.userId) } : {}),
    ...(entry.target.policyId ? { policyId: objectIdHex(entry.target.policyId) } : {}),
    ...(entry.target.pageId ? { pageId: objectIdHex(entry.target.pageId) } : {}),
    ...(entry.target.operationId ? { operationId: objectIdHex(entry.target.operationId) } : {}),
    ...(entry.target.provider !== undefined ? { provider: entry.target.provider } : {}),
  },
  operationId: entry.operationId,
  outcome: entry.outcome,
  detail: entry.detail,
  ...(entry.proposal ? { proposal: entry.proposal } : {}),
});

export const registerAdminAccessRoutes = <E extends OpenAPIHono<CrowiHonoBindings>>(
  app: E,
  crowi: Crowi,
  dispatcher: AuthorizationOperationDispatcher = createAdminAuthorizationDispatcher(crowi),
) => {
  app.use('/admin/access/*', createJwtAdminRequired(crowi));
  app.use('/admin/access', createJwtAdminRequired(crowi));

  const guard = createAdminGuard(logger, 'admin access request failed');

  return app
    .openapi(adminAccessRoutes.getRootPolicyRoute, async (c) =>
      guard(c, async () => {
        let head: Awaited<ReturnType<typeof readPolicyByScope>>;
        try {
          head = await readPolicyByScope(crowi, { kind: 'root' });
        } catch (err) {
          if (isScopeMismatch(err)) return scopeMismatch(c, { scope: 'root' });
          throw err;
        }
        if (!head) return reply(c, errorBody('NOT_FOUND'), 404);
        let bindings: readonly CanonicalPageAccessBinding[] | null = null;
        let code = '';
        try {
          bindings = await readCurrentPolicyGrants(crowi, head);
        } catch (err) {
          if (!(err instanceof SnapshotIntegrityError) || isScopeMismatch(err)) throw err;
          code = err.code;
        }
        // An unhealthy head names nothing, but stays addressable: its revision is what a replacement is published over.
        const names = await readPrincipalNames(crowi, bindings ?? [], { includeDeleted: false });
        if (!names) return reply(c, errorBody('NOT_FOUND'), 404);
        const base = { policyId: objectIdHex(head._id), authorizationEpoch: head.authorizationEpoch, headRevision: head.headRevision, ...names };
        if (bindings) return reply(c, { health: 'healthy', ...base, bindings: [...bindings] }, 200);
        return reply(c, { health: 'unhealthy', code, ...base, bindings: null }, 200);
      }),
    )
    .openapi(adminAccessRoutes.updateRootPolicyRoute, async (c) =>
      guard(c, async () => {
        const key = readIdempotencyKey(c);
        const body = c.req.valid('json');
        const revisionOk = body.expectedRevision === null || readObjectId(body.expectedRevision) !== null;
        if (!key || !revisionOk) return validationError(c, [...(key ? [] : ['idempotency-key']), ...(revisionOk ? [] : ['expectedRevision'])]);
        const outcome = await runRootPolicyEdit(crowi, adminOperationContext(c, dispatcher, key), {
          expectedRevision: body.expectedRevision,
          bindings: body.bindings,
          ...(body.confirmDestructive !== undefined ? { confirmDestructive: body.confirmDestructive } : {}),
          ...(body.confirmationDigest !== undefined ? { confirmationDigest: body.confirmationDigest } : {}),
          ...(body.confirmationReason !== undefined ? { confirmationReason: body.confirmationReason } : {}),
        });
        if (outcome.kind === 'root-missing') return reply(c, errorBody('NOT_FOUND'), 404);
        if (outcome.kind === 'scope-mismatch') return scopeMismatch(c, { scope: 'root' });
        if (outcome.kind === 'invalid-bindings') return validationError(c, ['bindings'], { bindingErrors: outcome.errors });
        if (outcome.kind === 'link-claims-pending') return reply(c, errorBody('AUTHORIZATION_OPERATION_IN_PROGRESS'), 409);
        return respondToOperation(c, outcome);
      }),
    )
    .openapi(adminAccessRoutes.listAuthorizationAuditRoute, async (c) =>
      guard(c, async () => {
        const query = c.req.valid('query');
        const limit = readLimit(query.limit);
        const roleId = query.roleId === undefined ? undefined : readObjectId(query.roleId);
        if (limit === null || roleId === null) return validationError(c, invalidFieldNames({ limit, roleId }));
        let after: ReturnType<typeof decodeAuthorizationAuditCursor> | undefined;
        try {
          after = query.after === undefined ? undefined : decodeAuthorizationAuditCursor(query.after, roleId ? objectIdHex(roleId) : null);
        } catch (err) {
          if (err instanceof AuthorizationModelValidationError) return validationError(c, ['after']);
          throw err;
        }
        const page = await readAuthorizationAuditEvents(crowi, { after, limit, ...(roleId ? { roleId } : {}) });
        const userIds = page.items.flatMap((entry) => [entry.actorId, ...(entry.target.userId ? [entry.target.userId] : [])]);
        const items = page.items.map(auditToWire);
        const userNames = await readUserNames(crowi, userIds, { includeDeleted: false });
        return reply(c, { items, next: page.next ? encodeAuthorizationAuditCursor(page.next) : null, userNames }, 200);
      }),
    )
    .openapi(adminAccessRoutes.getRecoveryReportRoute, async (c) =>
      guard(c, async () => {
        try {
          return reply(c, await buildRecoveryReport(crowi), 200);
        } catch (err) {
          // A policy row whose scope cannot be captured fails the listing as a whole: no partial categories or totals.
          if (isScopeMismatch(err)) return scopeMismatch(c, { scope: 'inventory' });
          throw err;
        }
      }),
    )
    .openapi(adminAccessRoutes.resumeAdminPageCreationRoute, async (c) =>
      guard(c, async () => {
        const { pageId } = c.req.valid('param');
        // The administrator only asks: the receipt's own requester and accepted scope decide the publication.
        const outcome = await finishHierarchyCreation(crowi, { pageId: new Types.ObjectId(pageId), requester: { kind: 'admin' } });
        switch (outcome.kind) {
          case 'created':
          case 'published':
            return reply(c, creationReceiptBody(outcome.pageId), 200);
          case 'pending':
            return reply(c, creationPendingBody(outcome.pageId), 202);
          case 'scope-changed':
          case 'path-conflict':
          case 'cancelled':
            return reply(c, creationConflictBody(outcome.kind, outcome.pageId), 409);
          case 'denied':
          case 'not-found':
            return reply(c, PAGE_NOT_FOUND_BODY, 404);
        }
      }),
    )
    .openapi(adminAccessRoutes.cancelAdminPageCreationRoute, async (c) =>
      guard(c, async () => {
        const { pageId } = c.req.valid('param');
        const outcome = await cancelHierarchyCreation(crowi, { pageId: new Types.ObjectId(pageId), requester: { kind: 'admin' } });
        switch (outcome.kind) {
          case 'cancelled':
            // A replay was cancelled earlier (possibly by its author), not by this request.
            if (!outcome.replay) {
              await appendAdminActionAudit(crowi, { actorId: c.get('user')._id, kind: 'page-creation.cancel', target: { pageId: outcome.pageId } });
            }
            return reply(c, creationCancelledBody(outcome.pageId), 200);
          case 'published':
          case 'indeterminate':
            return reply(c, creationConflictBody('not-cancellable', outcome.pageId), 409);
          case 'not-found':
            return reply(c, PAGE_NOT_FOUND_BODY, 404);
        }
      }),
    )
    .openapi(adminAccessRoutes.getRecoveryRepairRoute, async (c) =>
      guard(c, async () => {
        const { operationId } = c.req.valid('param');
        const result = await readRecoveryRepairResult(crowi, new Types.ObjectId(operationId));
        if (!result) return reply(c, errorBody('NOT_FOUND'), 404);
        return reply(c, result, result.outcome === 'pending' ? 202 : 200);
      }),
    )
    .openapi(adminAccessRoutes.resumeRecoveryRepairRoute, async (c) =>
      guard(c, async () => {
        const { operationId } = c.req.valid('param');
        // The strict empty body is the whole input: no command, mode or confirmation is ever taken here.
        c.req.valid('json');
        const result = await resumeRecoveryRepair(crowi, { ports: dispatcher.ports }, new Types.ObjectId(operationId));
        if (!result) return reply(c, errorBody('NOT_FOUND'), 404);
        return reply(c, result, result.outcome === 'pending' ? 202 : 200);
      }),
    )
    .openapi(adminAccessRoutes.runAuthorizationSweepRoute, async (c) =>
      guard(c, async () => {
        const body = (c.req.valid('json') ?? {}) as { cursor?: unknown; batchSize?: number; creationCursor?: unknown; searchWorkCursor?: unknown };
        try {
          return reply(
            c,
            await runAdminAuthorizationSweep(crowi, dispatcher, {
              cursor: body.cursor,
              batchSize: body.batchSize,
              creationCursor: body.creationCursor,
              searchWorkCursor: body.searchWorkCursor,
            }),
            200,
          );
        } catch (err) {
          if (err instanceof AuthorizationSweepCursorError) return validationError(c, [body.batchSize !== undefined ? 'batchSize' : 'cursor']);
          throw err;
        }
      }),
    );
};
