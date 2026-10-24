/**
 * The policy restore contract: the strict request, the two routes' statuses and bodies, the shared error envelope with
 * the restore blocker variant, and the typed client surface. Pure data, no server.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { CrowiApiClient } from '../client';
import { AccessChangeErrorSchema, AccessChangePlanSchema } from '../schemas/access-change-plans';
import { RestorePolicyRequestSchema } from '../schemas/access-change-restore';
import { accessChangeRestoreRoutes } from './access-change-restore';

const ID = 'a'.repeat(24);
const NOW = '2026-10-24T00:00:00.000Z';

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
  restoreOfOperationId: ID,
  execution: null,
  capabilities: { canReview: false, canApprove: false, canResume: false, canReject: false },
  details: null,
};

describe('RestorePolicyRequestSchema', () => {
  it('accepts a lowercase 24-hex operation id and is strict', () => {
    assert.ok(RestorePolicyRequestSchema.safeParse({ operationId: ID }).success);
    assert.equal(RestorePolicyRequestSchema.safeParse({ operationId: ID, extra: 1 }).success, false);
    assert.equal(RestorePolicyRequestSchema.safeParse({ operationId: ID.toUpperCase() }).success, false);
    assert.equal(RestorePolicyRequestSchema.safeParse({ operationId: 'x' }).success, false);
    assert.equal(RestorePolicyRequestSchema.safeParse({}).success, false);
  });
});

describe('routes', () => {
  it('are the preview and create routes with their statuses', () => {
    const { previewPolicyRestoreRoute: preview, createPolicyRestoreRoute: create } = accessChangeRestoreRoutes;
    assert.equal(preview.method, 'post');
    assert.equal(preview.path, '/access-change-plans/restore-policy/preview');
    assert.equal(create.method, 'post');
    assert.equal(create.path, '/access-change-plans/restore-policy');
    for (const status of [200, 400, 401, 403, 404, 409, 413, 422, 429, 500, 503]) assert.ok(status in preview.responses, `preview ${status}`);
    for (const status of [200, 201, 400, 401, 403, 404, 409, 413, 422, 429, 500, 503]) assert.ok(status in create.responses, `create ${status}`);
    assert.equal('headers' in (preview.request ?? {}), false);
    assert.ok(create.request?.headers);
  });

  it('answers a plan whose restoreOfOperationId is the operation', () => {
    assert.ok(AccessChangePlanSchema.safeParse(plan).success);
    assert.equal(AccessChangePlanSchema.parse(plan).restoreOfOperationId, ID);
  });
});

describe('restore error bodies', () => {
  const body = (code: string, blockers?: unknown[]) => ({ error: { code, message: 'm', ...(blockers ? { details: { blockers } } : {}) } });

  it('404 OPERATION_NOT_FOUND carries no details', () => {
    assert.ok(AccessChangeErrorSchema.safeParse(body('OPERATION_NOT_FOUND')).success);
  });

  it('409 RESTORE_CONFLICT accepts every conflict reason with an optional count', () => {
    for (const reason of ['anchor-changed', 'head-changed', 'source-changed', 'pages-repointed', 'pages-trashed', 'pages-moved', 'pages-hidden']) {
      assert.ok(AccessChangeErrorSchema.safeParse(body('RESTORE_CONFLICT', [{ reason }])).success, reason);
      assert.ok(AccessChangeErrorSchema.safeParse(body('RESTORE_CONFLICT', [{ reason, count: 2 }])).success, `${reason} count`);
    }
  });

  it('422 RESTORE_UNAVAILABLE accepts every unavailable reason', () => {
    for (const reason of ['receipt-unavailable', 'receipt-unusable', 'retained-policy-reused', 'snapshot-missing']) {
      assert.ok(AccessChangeErrorSchema.safeParse(body('RESTORE_UNAVAILABLE', [{ reason }])).success, reason);
    }
  });

  it('422 IMPACT_INCOMPLETE carries its limit and an unknown reason is refused', () => {
    assert.ok(AccessChangeErrorSchema.safeParse(body('IMPACT_INCOMPLETE', [{ code: 'IMPACT_INCOMPLETE', limit: 'unstable' }])).success);
    assert.equal(AccessChangeErrorSchema.safeParse(body('RESTORE_CONFLICT', [{ reason: 'whatever' }])).success, false);
  });
});

describe('typed client', () => {
  it('exposes both restore routes', () => {
    const typeOnly = (client: CrowiApiClient) => {
      void client['access-change-plans']['restore-policy'].$post;
      void client['access-change-plans']['restore-policy'].preview.$post;
    };
    assert.equal(typeof typeOnly, 'function');
  });
});
