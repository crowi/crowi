/**
 * RFC-0006 Phase 4 Batch 9 — admin path-prefix smoke test (RFC open
 * question 4). Asserts every admin route path begins with `/admin/`.
 * Failing this is a sign that an admin sub-contract was edited and the
 * `/admin/<sub>` prefix was accidentally dropped — that would route
 * the endpoint into an unrelated handler family at runtime and bypass
 * the `createJwtAdminRequired` install.
 *
 * Run with `node --test` (built-in test runner) — no jest / vitest dep
 * needed because the assertion is pure-data.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  RECOVERY_REPAIR_KINDS,
  RecoveryReportSchema,
  RecoveryRepairCommandSchema,
  RecoveryRepairRequestSchema,
  RecoveryRepairResultSchema,
  ResumeRecoveryRepairRequestSchema,
} from '../../schemas/admin/access';
import { adminAccessRoutes } from './access';
import { adminAiIntegrationsRoutes } from './ai-integrations';
import { adminAppRoutes } from './app';
import { adminArtifactRoutes } from './artifact';
import { adminAuthProvidersRoutes } from './auth-providers';
import { adminAuthTestSignInRoutes } from './auth-test-sign-in';
import { adminFeedRoutes } from './feed';
import { adminMailRoutes } from './mail';
import { adminPageDeletionRoutes } from './page-deletion';
import { adminPasswordSignInRoutes } from './password-sign-in';
import { adminPluginsRoutes } from './plugins';
import { adminSearchRoutes } from './search';
import { adminSearchMissRoutes } from './search-misses';
import { adminSecurityRoutes } from './security';
import { adminStorageRoutes } from './storage';
import { adminUsersRoutes } from './users';

const allAdminRoutes = [
  ...Object.entries(adminAccessRoutes),
  ...Object.entries(adminAiIntegrationsRoutes),
  ...Object.entries(adminAppRoutes),
  ...Object.entries(adminArtifactRoutes),
  ...Object.entries(adminAuthProvidersRoutes),
  ...Object.entries(adminAuthTestSignInRoutes),
  ...Object.entries(adminFeedRoutes),
  ...Object.entries(adminSecurityRoutes),
  ...Object.entries(adminMailRoutes),
  ...Object.entries(adminPageDeletionRoutes),
  ...Object.entries(adminPasswordSignInRoutes),
  ...Object.entries(adminStorageRoutes),
  ...Object.entries(adminSearchRoutes),
  ...Object.entries(adminSearchMissRoutes),
  ...Object.entries(adminUsersRoutes),
  ...Object.entries(adminPluginsRoutes),
];

describe('admin contract path prefix', () => {
  it('every admin route path starts with /admin/', () => {
    for (const [name, route] of allAdminRoutes) {
      assert.ok(route.path.startsWith('/admin/'), `Route ${name} has path "${route.path}" which does not start with "/admin/"`);
    }
  });

  it('every admin route declares a method', () => {
    for (const [name, route] of allAdminRoutes) {
      assert.ok(typeof route.method === 'string' && route.method.length > 0, `Route ${name} is missing a method declaration`);
    }
  });
});

const ID = '0123456789abcdef01234567';
const DIGEST = 'a'.repeat(64);

describe('D-2のCLI union/HTTP status/client型、未知field/mode/IDを拒否', () => {
  it('accepts exactly the seven command kinds and refuses unknown fields, a mode and non-canonical ids', () => {
    const samples: Record<(typeof RECOVERY_REPAIR_KINDS)[number], Record<string, unknown>> = {
      'add-manager': { kind: 'add-manager', policyId: ID, principalType: 'role', principalId: ID },
      'repoint-page': { kind: 'repoint-page', pageId: ID, targetPolicyId: ID },
      'resume-operation': { kind: 'resume-operation', operationId: ID },
      'repair-marker': { kind: 'repair-marker', pageId: ID, operationId: ID },
      'adopt-marker': { kind: 'adopt-marker', pageId: ID, operationId: ID, targetPolicyId: ID },
      'close-unproven-operation': { kind: 'close-unproven-operation', operationId: ID },
      'reconcile-relations': { kind: 'reconcile-relations', userId: ID },
    };
    for (const sample of Object.values(samples)) {
      assert.ok(RecoveryRepairCommandSchema.safeParse(sample).success, String(sample.kind));
      assert.equal(RecoveryRepairCommandSchema.safeParse({ ...sample, mode: 'maintenance' }).success, false);
      assert.equal(RecoveryRepairCommandSchema.safeParse({ ...sample, extra: 1 }).success, false);
    }
    assert.equal(RecoveryRepairCommandSchema.safeParse({ kind: 'repair-everything' }).success, false);
    assert.equal(RecoveryRepairCommandSchema.safeParse({ kind: 'resume-operation', operationId: ID.toUpperCase() }).success, false);
    assert.equal(RecoveryRepairCommandSchema.safeParse({ kind: 'resume-operation', operationId: 'not-an-id' }).success, false);
    assert.equal(RecoveryRepairCommandSchema.safeParse({ kind: 'add-manager', policyId: ID, principalType: 'linkClaimant', principalId: ID }).success, false);
  });

  it('checks the expected of the command kind and keeps the binding confirmation to add-manager', () => {
    const base = { confirmationDigest: DIGEST, confirm: true as const };
    assert.ok(
      RecoveryRepairRequestSchema.safeParse({
        ...base,
        command: { kind: 'repoint-page', pageId: ID, targetPolicyId: ID },
        expected: { pageGeneration: 4, targetRevision: ID, targetEpoch: 2 },
      }).success,
    );
    // An expected of another kind, a negative generation, a missing confirm, or an unknown field is refused.
    assert.equal(
      RecoveryRepairRequestSchema.safeParse({ ...base, command: { kind: 'repoint-page', pageId: ID, targetPolicyId: ID }, expected: { operationId: ID } })
        .success,
      false,
    );
    assert.equal(
      RecoveryRepairRequestSchema.safeParse({
        ...base,
        command: { kind: 'repoint-page', pageId: ID, targetPolicyId: ID },
        expected: { pageGeneration: -1, targetRevision: ID, targetEpoch: 2 },
      }).success,
      false,
    );
    assert.equal(
      RecoveryRepairRequestSchema.safeParse({
        confirmationDigest: DIGEST,
        command: { kind: 'resume-operation', operationId: ID },
        expected: { operationId: ID },
      }).success,
      false,
    );
    assert.equal(
      RecoveryRepairRequestSchema.safeParse({ ...base, command: { kind: 'resume-operation', operationId: ID }, expected: { operationId: ID }, mode: 'online' })
        .success,
      false,
    );
    const destructive = { confirmDestructive: true as const, confirmationReason: 'no-actionable-manager' as const, bindingConfirmationDigest: DIGEST };
    assert.ok(
      RecoveryRepairRequestSchema.safeParse({
        ...base,
        ...destructive,
        command: { kind: 'add-manager', policyId: ID, principalType: 'user', principalId: ID },
        expected: { policyRevision: null, policyEpoch: 1 },
      }).success,
    );
    assert.equal(
      RecoveryRepairRequestSchema.safeParse({ ...base, ...destructive, command: { kind: 'resume-operation', operationId: ID }, expected: { operationId: ID } })
        .success,
      false,
    );
  });

  it('keeps acknowledgeWiden to the two repairs that choose a target', () => {
    const base = { confirmationDigest: DIGEST, confirm: true as const, acknowledgeWiden: true as const };
    const expected = { pageGeneration: 1, targetRevision: ID, targetEpoch: 1, access: 'may-widen' };
    assert.ok(RecoveryRepairRequestSchema.safeParse({ ...base, command: { kind: 'repoint-page', pageId: ID, targetPolicyId: ID }, expected }).success);
    assert.ok(
      RecoveryRepairRequestSchema.safeParse({
        ...base,
        command: { kind: 'adopt-marker', pageId: ID, operationId: ID, targetPolicyId: ID },
        expected: { ...expected, operationId: ID },
      }).success,
    );
    for (const [command, other] of [
      [{ kind: 'resume-operation', operationId: ID }, { operationId: ID }],
      [
        { kind: 'repair-marker', pageId: ID, operationId: ID },
        { pageGeneration: 1, operationId: ID },
      ],
      [
        { kind: 'add-manager', policyId: ID, principalType: 'user', principalId: ID },
        { policyRevision: null, policyEpoch: 1 },
      ],
    ] as const) {
      assert.equal(RecoveryRepairRequestSchema.safeParse({ ...base, command, expected: other }).success, false, command.kind);
    }
  });

  it('declares only the status read and the obligation retry over HTTP, with a strict empty body', () => {
    const recovery = Object.values(adminAccessRoutes).filter((route) => route.path.startsWith('/admin/access/recovery/operations'));
    assert.deepEqual(recovery.map((route) => `${route.method} ${route.path}`).sort(), [
      'get /admin/access/recovery/operations/{operationId}',
      'post /admin/access/recovery/operations/{operationId}/resume',
    ]);
    for (const route of recovery) assert.deepEqual(Object.keys(route.responses).sort(), ['200', '202', '400', '401', '403', '404', '500']);
    assert.ok(!Object.values(adminAccessRoutes).some((route) => /repair|preview|apply/.test(route.path.replace('/recovery/operations', ''))));
    assert.ok(ResumeRecoveryRepairRequestSchema.safeParse({}).success);
    assert.equal(ResumeRecoveryRepairRequestSchema.safeParse({ command: { kind: 'resume-operation', operationId: ID } }).success, false);
    assert.equal(ResumeRecoveryRepairRequestSchema.safeParse({ mode: 'maintenance' }).success, false);
  });

  it('types the three result shapes and the eleven inventory categories with row actions', () => {
    assert.ok(RecoveryRepairResultSchema.safeParse({ operationId: ID, outcome: 'repaired', resolution: 'closed-unproven', targetOperationId: ID }).success);
    assert.ok(RecoveryRepairResultSchema.safeParse({ operationId: ID, outcome: 'pending', code: 'REPAIR_MAINTENANCE_REQUIRED' }).success);
    assert.ok(RecoveryRepairResultSchema.safeParse({ operationId: ID, outcome: 'failed', code: 'REPAIR_INCOMPLETE', partial: true }).success);
    assert.equal(RecoveryRepairResultSchema.safeParse({ operationId: ID, outcome: 'pending', code: 'some-raw-stored-code' }).success, false);
    const categories = Object.keys(RecoveryReportSchema.shape.categories.shape);
    assert.equal(categories.length, 11);
    assert.ok(categories.includes('malformed-marker-evidence'));
  });
});
