/**
 * The permission-change plan contract: command union, plan / diff / impact shapes, the closed error-code list and
 * the typed client surface. Pure data, no server.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { CrowiApiClient } from '../client';
import { ERROR_CODES } from '../errors/codes';
import {
  ACCESS_CHANGE_ERROR_CODES,
  AccessChangeApiErrorSchema,
  AccessChangeBlockerSchema,
  AccessChangeCommandSchema,
  AccessChangeDiffSchema,
  AccessChangeErrorSchema,
  AccessChangeExecutionSchema,
  AccessChangeIdempotencyHeaderSchema,
  AccessChangeImpactSchema,
  AccessChangePlanSchema,
  AccessChangePreviewSchema,
  AccessChangeProposeRequestSchema,
} from '../schemas/access-change-plans';
import { WebApprovalRequiredErrorSchema } from '../schemas/page-access';
import { accessChangePlanRoutes } from './access-change-plans';
import { pageAccessRoutes } from './page-access';

const ID = 'a'.repeat(24);
const NOW = '2026-10-24T00:00:00.000Z';

const counts = Object.fromEntries(
  [
    'usersLosingRead',
    'usersGainingRead',
    'usersLosingManage',
    'policyUserPairsLosingRead',
    'policyUserPairsGainingRead',
    'pageUserPairsLosingRead',
    'pageUserPairsGainingRead',
    'governedPageCount',
    'descendantPageCount',
    'trashPageCount',
    'draftPageCount',
    'retainedChildAnchorCount',
    'affectedPolicyCount',
  ].map((key) => [key, null]),
);

const impact = {
  complete: true,
  truncated: false,
  unstable: false,
  evaluatedAt: NOW,
  limits: { activeUsers: 500, policies: 256, pages: 5000, userPolicyPairs: 128000, userPagePairs: 500000 },
  counts,
  countsVisibility: 'admin-only',
  blockers: [],
  pages: [],
  hiddenCount: 0,
  displayTruncated: false,
  alreadyManagerlessPolicyIds: [],
};
const risk = { expands: false, contracts: false, changesInheritance: false, proposerLosesManage: null, approverLosesManage: null, noActionableManager: null };
const names = { everyoneRoleId: ID, roleNames: {}, userNames: {} };
const policyDiff = {
  kind: 'page-policy',
  pageId: ID,
  path: null,
  policyState: { before: 'inherited', after: 'explicit' },
  bindings: { before: [], after: [{ principalType: 'user', principalId: ID, level: 'manage' }] },
  inheritedSource: { before: { policyId: ID, kind: 'root', path: null }, after: null },
  linkShare: { before: null, after: 'read', change: 'enabled', explanation: 'x' },
};
const details = { command: { kind: 'page-policy.inherit', pageId: ID }, hasChanges: true, diff: policyDiff, impact, risk, approvable: true, ...names };
const plan = {
  planId: ID,
  state: 'proposed',
  staleReason: null,
  proposerId: ID,
  createdAt: NOW,
  expiresAt: NOW,
  reviewUrl: null,
  creationKey: 'k'.repeat(16),
  replay: false,
  digest: 'd'.repeat(64),
  restoreOfOperationId: null,
  execution: null,
  capabilities: { canReview: false, canApprove: false, canResume: false, canReject: false },
  details,
};

describe('AccessChangeCommandSchema', () => {
  it('accepts each of the seven kinds', () => {
    const commands = [
      { kind: 'page-policy.replace', pageId: ID, bindings: [{ principalType: 'user', principalId: ID, level: 'manage' }] },
      { kind: 'page-policy.inherit', pageId: ID },
      { kind: 'role.create', values: { displayName: 'Editors', color: null, order: 1 } },
      { kind: 'role.update', roleId: ID, values: { description: 'd' } },
      { kind: 'role.delete', roleId: ID },
      { kind: 'membership.add', roleId: ID, userId: ID },
      { kind: 'membership.remove', roleId: ID, userId: ID },
    ];
    for (const command of commands) assert.ok(AccessChangeCommandSchema.safeParse(command).success, command.kind);
  });

  it('rejects an unknown kind, an unknown field, an array of commands and the execution knobs', () => {
    assert.equal(AccessChangeCommandSchema.safeParse({ kind: 'page.trash', pageId: ID }).success, false);
    assert.equal(AccessChangeCommandSchema.safeParse({ kind: 'page-policy.inherit', pageId: ID, admin: true }).success, false);
    assert.equal(AccessChangeCommandSchema.safeParse([{ kind: 'page-policy.inherit', pageId: ID }]).success, false);
    for (const extra of ['expectedGeneration', 'confirmDestructive', 'confirmationDigest', 'approverId']) {
      assert.equal(AccessChangeCommandSchema.safeParse({ kind: 'role.delete', roleId: ID, [extra]: 'x' }).success, false, extra);
      assert.equal(AccessChangeProposeRequestSchema.safeParse({ command: { kind: 'role.delete', roleId: ID }, [extra]: 'x' }).success, false, extra);
    }
  });

  it('bounds Role values and requires a non-empty role.update partial', () => {
    assert.equal(AccessChangeCommandSchema.safeParse({ kind: 'role.create', values: { displayName: '' } }).success, false);
    assert.equal(AccessChangeCommandSchema.safeParse({ kind: 'role.create', values: { displayName: 'x'.repeat(257) } }).success, false);
    assert.equal(AccessChangeCommandSchema.safeParse({ kind: 'role.create', values: { displayName: 'x', description: 'd'.repeat(4097) } }).success, false);
    assert.equal(AccessChangeCommandSchema.safeParse({ kind: 'role.create', values: { displayName: 'x', color: 'c'.repeat(65) } }).success, false);
    assert.equal(AccessChangeCommandSchema.safeParse({ kind: 'role.create', values: { displayName: 'x', order: Number.POSITIVE_INFINITY } }).success, false);
    assert.equal(AccessChangeCommandSchema.safeParse({ kind: 'role.update', roleId: ID, values: {} }).success, false);
    assert.equal(AccessChangeCommandSchema.safeParse({ kind: 'role.update', roleId: ID, values: { displayName: 'x', surprise: 1 } }).success, false);
  });

  it('requires lowercase hex ids', () => {
    assert.equal(AccessChangeCommandSchema.safeParse({ kind: 'role.delete', roleId: ID.toUpperCase() }).success, false);
  });
});

describe('AccessChangeDiffSchema', () => {
  it('accepts the three variants', () => {
    assert.ok(AccessChangeDiffSchema.safeParse(policyDiff).success);
    const role = {
      kind: 'role',
      roleId: ID,
      attributes: { before: null, after: { displayName: 'a', description: null, color: null, order: 0, status: 'active' } },
    };
    assert.ok(AccessChangeDiffSchema.safeParse(role).success);
    assert.ok(AccessChangeDiffSchema.safeParse({ kind: 'membership', userId: ID, roleId: ID, roleIds: { before: [], after: [ID] } }).success);
  });

  it('is strict', () => {
    assert.equal(AccessChangeDiffSchema.safeParse({ ...policyDiff, extra: 1 }).success, false);
    assert.equal(
      AccessChangeDiffSchema.safeParse({ kind: 'membership', userId: ID, roleId: ID, roleIds: { before: [], after: [] }, email: 'a@b' }).success,
      false,
    );
  });
});

describe('impact and blockers', () => {
  it('accepts every blocker variant, including a restore blocker without a count', () => {
    for (const blocker of [
      { code: 'NO_ACTIONABLE_MANAGER', reason: 'transition', policyId: ID },
      { code: 'NO_ACTIONABLE_MANAGER', reason: 'no-exact-user-manager', policyId: ID },
      { code: 'IMPACT_INCOMPLETE', limit: 'evidenceBytes' },
      { code: 'NO_CHANGES' },
      { reason: 'pages-hidden' },
      { reason: 'pages-moved', count: 2 },
    ]) {
      assert.ok(AccessChangeBlockerSchema.safeParse(blocker).success, JSON.stringify(blocker));
    }
    assert.equal(AccessChangeBlockerSchema.safeParse({ code: 'NO_CHANGES', reason: 'head-changed' }).success, false);
    assert.equal(AccessChangeBlockerSchema.safeParse({ code: 'IMPACT_INCOMPLETE', limit: 'cpu' }).success, false);
  });

  it('keeps unknown counts null, requires evaluatedAt, and gives an impact page a non-null path', () => {
    assert.ok(AccessChangeImpactSchema.safeParse(impact).success);
    const { evaluatedAt: _evaluatedAt, ...withoutEvaluatedAt } = impact;
    assert.equal(AccessChangeImpactSchema.safeParse(withoutEvaluatedAt).success, false);
    assert.ok(AccessChangeImpactSchema.safeParse({ ...impact, pages: [{ pageId: ID, path: '/a' }] }).success);
    assert.equal(AccessChangeImpactSchema.safeParse({ ...impact, pages: [{ pageId: ID, path: null }] }).success, false);
    assert.equal(AccessChangeImpactSchema.safeParse({ ...impact, limits: { ...impact.limits, activeUsers: 501 } }).success, false);
  });
});

describe('AccessChangePlanSchema', () => {
  it('accepts a plan with details and a minimal plan with details null', () => {
    assert.ok(AccessChangePlanSchema.safeParse(plan).success);
    assert.ok(AccessChangePlanSchema.safeParse({ ...plan, details: null, reviewUrl: 'https://wiki.example/_access-change-plans/x' }).success);
  });

  it('closes the state, staleReason and restoreOfOperationId vocabulary', () => {
    for (const state of ['proposed', 'stale', 'rejected', 'expired', 'executing', 'completed', 'failed']) {
      assert.ok(AccessChangePlanSchema.safeParse({ ...plan, state }).success, state);
    }
    assert.equal(AccessChangePlanSchema.safeParse({ ...plan, state: 'approved' }).success, false);
    for (const staleReason of ['no-actionable-manager', 'evidence-changed', 'restore-source-conflict']) {
      assert.ok(AccessChangePlanSchema.safeParse({ ...plan, state: 'stale', staleReason }).success, staleReason);
    }
    assert.equal(AccessChangePlanSchema.safeParse({ ...plan, staleReason: 'other' }).success, false);
    assert.ok(AccessChangePlanSchema.safeParse({ ...plan, restoreOfOperationId: ID }).success);
    assert.equal(AccessChangePlanSchema.safeParse({ ...plan, extra: 1 }).success, false);
  });

  it('omits execution.operationId until it is attached and closes failureCode, pendingReason and outcome', () => {
    const execution = { outcome: 'pending', pendingReason: 'in-progress', failureCode: null, operationFailureCode: null, retryAt: null };
    assert.ok(AccessChangeExecutionSchema.safeParse(execution).success);
    assert.ok(AccessChangeExecutionSchema.safeParse({ ...execution, operationId: ID }).success);
    assert.equal(AccessChangeExecutionSchema.safeParse({ ...execution, operationId: null }).success, false);
    for (const failureCode of [
      'plan-stale',
      'authorization-lost',
      'no-actionable-manager',
      'approver-loses-manage',
      'evaluation-unavailable',
      'command-rejected',
      'recovery-closed',
    ]) {
      assert.ok(
        AccessChangeExecutionSchema.safeParse({ ...execution, outcome: 'failed', pendingReason: null, failureCode, operationFailureCode: 'role-name-taken' })
          .success,
        failureCode,
      );
    }
    for (const pendingReason of ['in-progress', 'evaluation-unavailable', 'recovery-required']) {
      assert.ok(AccessChangeExecutionSchema.safeParse({ ...execution, pendingReason }).success, pendingReason);
    }
    assert.equal(AccessChangeExecutionSchema.safeParse({ ...execution, failureCode: 'boom' }).success, false);
    assert.equal(AccessChangeExecutionSchema.safeParse({ ...execution, outcome: 'done' }).success, false);
  });

  it('carries the preview digest only on a preview', () => {
    const preview = { ...details, previewDigest: 'p'.repeat(64) };
    assert.ok(AccessChangePreviewSchema.safeParse(preview).success);
    assert.equal(AccessChangePreviewSchema.safeParse(details).success, false);
    assert.equal(AccessChangePlanSchema.safeParse({ ...plan, details: preview }).success, false);
  });
});

describe('creation key', () => {
  it('is 16..128 of A-Za-z0-9_-', () => {
    assert.ok(AccessChangeIdempotencyHeaderSchema.safeParse({ 'idempotency-key': 'a'.repeat(16) }).success);
    assert.ok(AccessChangeIdempotencyHeaderSchema.safeParse({ 'idempotency-key': `${'a-_'.repeat(40)}ab` }).success);
    assert.equal(AccessChangeIdempotencyHeaderSchema.safeParse({ 'idempotency-key': 'a'.repeat(15) }).success, false);
    assert.equal(AccessChangeIdempotencyHeaderSchema.safeParse({ 'idempotency-key': 'a'.repeat(129) }).success, false);
    assert.equal(AccessChangeIdempotencyHeaderSchema.safeParse({ 'idempotency-key': `${'a'.repeat(15)} ` }).success, false);
  });
});

describe('errors', () => {
  it('lists every plan route code and none of the existing-command rejections', () => {
    const codes: readonly string[] = ACCESS_CHANGE_ERROR_CODES;
    for (const code of [
      'VALIDATION_ERROR',
      'AUTHENTICATION_REQUIRED',
      'USER_REGISTERED',
      'USER_SUSPENDED',
      'USER_INVITED',
      'INSUFFICIENT_SCOPE',
      'ADMIN_REQUIRED',
      'PAGE_NOT_GRANTED',
      'WEB_APPROVAL_REQUIRED',
      'PAGE_NOT_FOUND',
      'NOT_FOUND',
      'OPERATION_NOT_FOUND',
      'APPROVAL_REQUIRED',
      'PLAN_STALE',
      'PLAN_EXPIRED',
      'PLAN_REJECTED',
      'REVIEW_STALE',
      'IDEMPOTENCY_KEY_CONFLICT',
      'ROOT_PAGE_FOLLOWS_DEFAULT',
      'RESTORE_CONFLICT',
      'AUTHORIZATION_OPERATION_IN_PROGRESS',
      'POLICY_MODEL_REQUIRED',
      'REQUEST_TOO_LARGE',
      'NO_ACTIONABLE_MANAGER',
      'IMPACT_INCOMPLETE',
      'NO_CHANGES',
      'RESTORE_UNAVAILABLE',
      'PLAN_LIMIT_EXCEEDED',
      'RATE_LIMITED',
      'IMPACT_BUSY',
      'AUTHORIZATION_UNAVAILABLE',
      'INTERNAL_ERROR',
    ]) {
      assert.ok(codes.includes(code), code);
    }
    for (const code of ['ROLE_NAME_TAKEN', 'ROLE_PROTECTED', 'ROLE_IN_USE']) assert.equal(codes.includes(code), false, code);
    assert.equal(new Set(codes).size, codes.length);
  });

  it('keeps plan-only codes out of the global ERROR_CODES', () => {
    const global: readonly string[] = ERROR_CODES;
    for (const code of ['WEB_APPROVAL_REQUIRED', 'PLAN_STALE', 'RATE_LIMITED', 'NO_CHANGES', 'IMPACT_BUSY', 'INSUFFICIENT_SCOPE']) {
      assert.equal(global.includes(code), false, code);
    }
  });

  it('parses the envelope, the middleware bodies and rejects a code outside the list', () => {
    assert.ok(AccessChangeApiErrorSchema.safeParse({ error: { code: 'RATE_LIMITED', message: 'm', details: { retryAt: NOW } } }).success);
    assert.ok(
      AccessChangeApiErrorSchema.safeParse({ error: { code: 'NO_ACTIONABLE_MANAGER', message: 'm', details: { blockers: [{ code: 'NO_CHANGES' }] } } }).success,
    );
    assert.equal(AccessChangeApiErrorSchema.safeParse({ error: { code: 'ROLE_NAME_TAKEN', message: 'm' } }).success, false);
    assert.ok(
      AccessChangeErrorSchema.safeParse({ error: { code: 'VALIDATION_ERROR', message: 'm', details: { fieldErrors: { a: ['x'] }, formErrors: [] } } }).success,
    );
    assert.ok(AccessChangeErrorSchema.safeParse({ error: { code: 'USER_SUSPENDED', message: 'm', redirectTo: '/suspended' } }).success);
    assert.ok(AccessChangeErrorSchema.safeParse({ error: { code: 'AUTHENTICATION_REQUIRED', message: 'Authentication is required' } }).success);
  });
});

describe('routes', () => {
  it('are the four plan routes with their statuses', () => {
    const expected: Record<string, [string, string, number[]]> = {
      previewAccessChangeRoute: ['post', '/access-change-plans/preview', [200]],
      createAccessChangePlanRoute: ['post', '/access-change-plans', [200, 201]],
      getAccessChangePlanRoute: ['get', '/access-change-plans/{planId}', [200]],
      applyAccessChangePlanRoute: ['post', '/access-change-plans/{planId}/apply', [200, 202]],
    };
    assert.deepEqual(Object.keys(accessChangePlanRoutes).sort(), Object.keys(expected).sort());
    for (const [name, route] of Object.entries(accessChangePlanRoutes)) {
      const [method, path, ok] = expected[name];
      assert.equal(route.method, method, name);
      assert.equal(route.path, path, name);
      for (const status of [...ok, 400, 401, 403, 500]) assert.ok(status in route.responses, `${name} documents ${status}`);
    }
    for (const name of ['previewAccessChangeRoute', 'createAccessChangePlanRoute'] as const) {
      for (const status of [404, 409, 413, 422, 429, 503]) assert.ok(status in accessChangePlanRoutes[name].responses, `${name} documents ${status}`);
    }
  });
});

describe('policy PUT / DELETE', () => {
  it('document WEB_APPROVAL_REQUIRED beside the existing 403 variants', () => {
    assert.ok(WebApprovalRequiredErrorSchema.safeParse({ error: { code: 'WEB_APPROVAL_REQUIRED', message: 'm' } }).success);
    assert.equal(WebApprovalRequiredErrorSchema.safeParse({ error: { code: 'WEB_APPROVAL_REQUIRED', message: 'm', extra: 1 } }).success, false);
    assert.equal(WebApprovalRequiredErrorSchema.safeParse({ error: { code: 'PAGE_NOT_GRANTED', message: 'm' } }).success, false);
    for (const route of [pageAccessRoutes.replacePageAccessPolicyRoute, pageAccessRoutes.removePageAccessPolicyRoute]) {
      const content = JSON.stringify(route.responses[403]);
      assert.match(content, /WEB_APPROVAL_REQUIRED/);
      assert.match(content, /PAGE_NOT_GRANTED/);
      assert.match(content, /INSUFFICIENT_SCOPE/);
    }
  });
});

describe('typed client', () => {
  it('exposes the plan routes', () => {
    const typeOnly = (client: CrowiApiClient) => {
      void client['access-change-plans'].preview.$post;
      void client['access-change-plans'].$post;
      void client['access-change-plans'][':planId'].$get;
      void client['access-change-plans'][':planId'].apply.$post;
    };
    assert.equal(typeof typeOnly, 'function');
  });
});
