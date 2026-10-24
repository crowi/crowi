/**
 * The Web approval contract of a permission-change plan: review / approve / resume / reject shapes, their statuses
 * and the typed client surface. Pure data, no server.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { CrowiApiClient } from '../client';
import {
  AccessChangeAcknowledgementSchema,
  AccessChangeApprovalRequestSchema,
  AccessChangeEmptyRequestSchema,
  AccessChangeRejectionSchema,
  AccessChangeReviewSchema,
} from '../schemas/access-change-approval';
import { accessChangeApprovalRoutes } from './access-change-approval';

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

const review = {
  planId: ID,
  digest: 'd'.repeat(64),
  reviewId: ID,
  reviewDigest: 'r'.repeat(64),
  hasChanges: true,
  diff: { kind: 'membership', userId: ID, roleId: ID, roleIds: { before: [], after: [ID] } },
  impact: {
    complete: true,
    truncated: false,
    unstable: false,
    evaluatedAt: NOW,
    limits: { activeUsers: 500, policies: 256, pages: 5000, userPolicyPairs: 128000, userPagePairs: 500000 },
    counts,
    countsVisibility: 'admin',
    blockers: [],
    pages: [],
    hiddenCount: 0,
    displayTruncated: false,
    alreadyManagerlessPolicyIds: [],
  },
  risk: { expands: true, contracts: false, changesInheritance: false, proposerLosesManage: null, approverLosesManage: null, noActionableManager: null },
  approvable: true,
  everyoneRoleId: ID,
  roleNames: {},
  userNames: {},
  requiredAcknowledgements: ['scope-expands'],
  validUntil: NOW,
};

describe('AccessChangeReviewSchema', () => {
  it('accepts a review and is strict', () => {
    assert.ok(AccessChangeReviewSchema.safeParse(review).success);
    assert.equal(AccessChangeReviewSchema.safeParse({ ...review, extra: 1 }).success, false);
    assert.equal(AccessChangeReviewSchema.safeParse({ ...review, requiredAcknowledgements: ['confirmAll'] }).success, false);
  });
});

describe('AccessChangeApprovalRequestSchema', () => {
  const body = { digest: 'd'.repeat(64), reviewId: ID, acknowledgements: ['scope-expands'] };

  it('accepts the digest, the review id and acknowledgements', () => {
    assert.ok(AccessChangeApprovalRequestSchema.safeParse(body).success);
    assert.ok(AccessChangeApprovalRequestSchema.safeParse({ ...body, acknowledgements: [] }).success);
  });

  it('rejects a command, an actor, a confirmAll and an unknown acknowledgement', () => {
    for (const extra of ['command', 'approverId', 'confirmAll', 'evidence']) {
      assert.equal(AccessChangeApprovalRequestSchema.safeParse({ ...body, [extra]: 'x' }).success, false, extra);
    }
    assert.equal(AccessChangeApprovalRequestSchema.safeParse({ ...body, acknowledgements: ['yes'] }).success, false);
    assert.equal(AccessChangeApprovalRequestSchema.safeParse({ ...body, reviewId: 'x' }).success, false);
    assert.equal(AccessChangeApprovalRequestSchema.safeParse({ digest: body.digest, acknowledgements: [] }).success, false);
  });
});

describe('small schemas', () => {
  it('lists the five acknowledgements', () => {
    assert.deepEqual(AccessChangeAcknowledgementSchema.options, [
      'scope-expands',
      'scope-contracts',
      'approver-loses-manage',
      'proposer-loses-manage',
      'inheritance-changes',
    ]);
  });

  it('accepts only a rejected state and an empty body', () => {
    assert.ok(AccessChangeRejectionSchema.safeParse({ planId: ID, state: 'rejected' }).success);
    assert.equal(AccessChangeRejectionSchema.safeParse({ planId: ID, state: 'stale' }).success, false);
    assert.ok(AccessChangeEmptyRequestSchema.safeParse({}).success);
    assert.equal(AccessChangeEmptyRequestSchema.safeParse({ x: 1 }).success, false);
  });
});

describe('routes', () => {
  it('are the four approval routes with their statuses', () => {
    const expected: Record<string, [string, number[]]> = {
      reviewAccessChangePlanRoute: ['/access-change-plans/{planId}/review', [200, 409, 422, 503]],
      approveAccessChangePlanRoute: ['/access-change-plans/{planId}/approve', [200, 202, 409, 422, 503]],
      resumeAccessChangePlanRoute: ['/access-change-plans/{planId}/resume', [200, 202, 409, 503]],
      rejectAccessChangePlanRoute: ['/access-change-plans/{planId}/reject', [200, 409, 503]],
    };
    assert.deepEqual(Object.keys(accessChangeApprovalRoutes).sort(), Object.keys(expected).sort());
    for (const [name, route] of Object.entries(accessChangeApprovalRoutes)) {
      const [path, statuses] = expected[name];
      assert.equal(route.method, 'post', name);
      assert.equal(route.path, path, name);
      for (const status of [...statuses, 400, 401, 403, 404, 429, 500]) assert.ok(status in route.responses, `${name} documents ${status}`);
    }
  });
});

describe('typed client', () => {
  it('exposes the approval routes', () => {
    const typeOnly = (client: CrowiApiClient) => {
      void client['access-change-plans'][':planId'].review.$post;
      void client['access-change-plans'][':planId'].approve.$post;
      void client['access-change-plans'][':planId'].resume.$post;
      void client['access-change-plans'][':planId'].reject.$post;
    };
    assert.equal(typeof typeOnly, 'function');
  });
});
