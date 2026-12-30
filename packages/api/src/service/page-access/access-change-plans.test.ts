import { ALL_SCOPES, type AccessChangeCommand, type AccessChangePlan, type Scope } from '@crowi/api-contract';
import { createHash } from 'node:crypto';
import { Types } from 'mongoose';
import { readAccessChangePlan } from 'src/models/access-change-plan';
import * as stateModule from 'src/models/user-authorization-state';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import {
  binding,
  clearCollections,
  collectionOf,
  hexOf,
  joinRole,
  makeRole,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
  resetNonRootPolicies,
} from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import {
  AccessChangeRefusal,
  type AccessChangePrincipal,
  applyAccessChangeRequest,
  computeAccessChangeDigest,
  previewAccessChange,
  proposeAccessChange,
  readAccessChangeStatus,
} from './access-change-plans';
import { readPolicyByScope } from 'src/models/page-access-policy';

const plans = () => collectionOf('accesschangeplans');

let seq = 0;
const key = () => `plan-key-${Date.now().toString(36)}-${seq++}-xxxxxxxx`;

const principal = (userId: Types.ObjectId, over: Partial<AccessChangePrincipal> = {}): AccessChangePrincipal => ({
  userId,
  admin: false,
  scopes: ALL_SCOPES,
  credential: { kind: 'web', scopes: [] },
  ...over,
});

const isPlan = (value: AccessChangePlan | AccessChangeRefusal | unknown): value is AccessChangePlan => !(value instanceof AccessChangeRefusal);
const planOf = (value: AccessChangePlan | AccessChangeRefusal): AccessChangePlan => {
  if (!isPlan(value)) throw new Error(`refused: ${value.code} ${JSON.stringify(value.details)}`);
  return value;
};
const refusalOf = (value: unknown): AccessChangeRefusal => {
  if (!(value instanceof AccessChangeRefusal)) throw new Error(`expected a refusal, got ${JSON.stringify(value)}`);
  return value;
};

/** An own-policy Page governed by `bindings`. */
const ownedPage = async (bindings: Array<ReturnType<typeof binding>>, path = `/authz-plan-${seq++}`) => {
  const pageId = newId();
  const head = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: pageId });
  await pageUnder(head, { _id: pageId, path });
  return { pageId, head };
};

const replace = (pageId: Types.ObjectId, bindings: Array<ReturnType<typeof binding>>): AccessChangeCommand => ({
  kind: 'page-policy.replace',
  pageId: hexOf(pageId),
  bindings: bindings as never,
});

describe('access change plans (service)', () => {
  beforeEach(() => setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 }));

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await clearCollections('accesschangeplans', 'userauthorizationstates', 'rolememberships', 'pages');
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    await resetNonRootPolicies();
  });

  describe('storage and digest (AC-04)', () => {
    it('stores a proposed plan for 24 hours with an HMAC digest, and a preview digest from a few seconds earlier still matches', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('user', bob._id, 'read')]);
      const command = replace(pageId, [binding('user', alice._id, 'manage')]);
      const preview = await previewAccessChange(crowi, principal(alice._id), { command });
      expect(isPlan(preview)).toBe(true);
      const previewed = preview as Exclude<typeof preview, AccessChangeRefusal>;
      expect(await plans().countDocuments({})).toBe(0);
      expect(previewed.diff).toMatchObject({ kind: 'page-policy' });

      await new Promise((resolve) => setTimeout(resolve, 20));
      const plan = planOf(await proposeAccessChange(crowi, principal(alice._id), { command, previewDigest: previewed.previewDigest }, key()));
      expect(plan).toMatchObject({ state: 'proposed', replay: false, staleReason: null, restoreOfOperationId: null, execution: null });
      // A Web session that manages the target may review and reject its own proposal; nothing is approvable before a review.
      expect(plan.capabilities).toEqual({ canReview: true, canApprove: false, canResume: false, canReject: true });
      expect(new Date(plan.expiresAt).getTime() - new Date(plan.createdAt).getTime()).toBe(24 * 60 * 60 * 1000);
      expect(plan.digest).toMatch(/^[0-9a-f]{64}$/);
      expect(plan.details?.impact.evaluatedAt).not.toBe(previewed.impact.evaluatedAt);
      expect(plan.details?.hasChanges).toBe(true);
    });

    it('does not derive a non-admin digest from a plain hash of the hidden counts', async () => {
      const alice = await makeUser(crowi);
      const roleId = await makeRole(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('role', roleId, 'read')]);
      const plan = planOf(await proposeAccessChange(crowi, principal(alice._id), { command: replace(pageId, [binding('user', alice._id, 'manage')]) }, key()));
      for (let k = 0; k <= 50; k++) {
        const candidate = JSON.stringify({ usersLosingRead: k });
        expect(createHash('sha256').update(candidate).digest('hex')).not.toBe(plan.digest);
      }
      const row = (await readAccessChangePlan(crowi, newObjectId(plan.planId))) as NonNullable<Awaited<ReturnType<typeof readAccessChangePlan>>>;
      const input = {
        planId: plan.planId,
        proposerId: plan.proposerId,
        credential: row.credential,
        command: row.command,
        expected: row.expected,
        before: row.before,
        after: row.after,
        diff: row.diff as never,
        impact: row.impact as never,
        risk: row.risk as never,
        expiresAt: row.expiresAt,
      };
      expect(computeAccessChangeDigest(input)).toBe(plan.digest);
      expect(computeAccessChangeDigest({ ...input, credential: { kind: 'pat', tokenId: 'other' } })).not.toBe(plan.digest);
    });

    it('returns arrays in a fixed order and gives role.create a stored id that is not the preview candidate', async () => {
      const admin = await makeUser(crowi);
      const command: AccessChangeCommand = { kind: 'role.create', values: { displayName: `digest role ${seq++}` } };
      const preview = (await previewAccessChange(crowi, principal(admin._id, { admin: true }), { command })) as Exclude<
        Awaited<ReturnType<typeof previewAccessChange>>,
        AccessChangeRefusal
      >;
      const plan = planOf(await proposeAccessChange(crowi, principal(admin._id, { admin: true }), { command, previewDigest: preview.previewDigest }, key()));
      expect(plan.details?.diff).toMatchObject({ kind: 'role' });
      // No one is named in the diff of a Role, so this entry is there only because the status names the proposer.
      expect(preview.userNames).toEqual({});
      expect(plan.details?.userNames).toEqual({ [hexOf(admin._id)]: expect.objectContaining({ username: expect.any(String) }) });
      const previewRole = preview.diff.kind === 'role' ? preview.diff.roleId : '';
      const planRole = plan.details?.diff.kind === 'role' ? plan.details.diff.roleId : '';
      expect(planRole).toMatch(/^[0-9a-f]{24}$/);
      expect(planRole).not.toBe(previewRole);
      const row = await plans().findOne({ _id: newObjectId(plan.planId) });
      expect((row?.command as { generatedRoleId?: string }).generatedRoleId).toBe(planRole);
    });
  });

  describe('the notification of a proposal', () => {
    const notifications = () => collectionOf('notifications');
    const roleCreate = (): AccessChangeCommand => ({ kind: 'role.create', values: { displayName: `notified role ${seq++}` } });
    const tokenPrincipal = (userId: Types.ObjectId, kind: 'pat' | 'oauth' = 'pat') => principal(userId, { admin: true, credential: { kind, scopes: [] } });

    afterEach(async () => {
      await notifications().deleteMany({});
    });

    it('gives the proposer one row for a token proposal, a restore included, and none for a Web one or a replay', async () => {
      const admin = await makeUser(crowi);
      const k = key();
      const command = roleCreate();
      const stored = planOf(await proposeAccessChange(crowi, tokenPrincipal(admin._id), { command }, k));
      planOf(await proposeAccessChange(crowi, tokenPrincipal(admin._id), { command }, k));
      const restored = planOf(
        await proposeAccessChange(crowi, tokenPrincipal(admin._id, 'oauth'), { command: roleCreate() }, key(), { restoreOfOperationId: hexOf(newId()) }),
      );
      planOf(await proposeAccessChange(crowi, principal(admin._id, { admin: true }), { command: roleCreate() }, key()));

      const rows = await notifications().find({}).sort({ createdAt: 1 }).toArray();
      expect(rows.map((row) => String(row.target))).toEqual([stored.planId, restored.planId]);
      expect(rows[0]).toMatchObject({ user: admin._id, targetModel: 'AccessChangePlan', action: 'ACCESS_CHANGE', status: 'UNREAD', activities: [] });
      expect((rows[0].createdAt as Date).toISOString()).toBe(stored.createdAt);
    });

    it('makes one row when the same proposal is sent twice at once', async () => {
      const admin = await makeUser(crowi);
      const k = key();
      const command = roleCreate();
      const results = await Promise.all([1, 2].map(() => proposeAccessChange(crowi, tokenPrincipal(admin._id), { command }, k)));
      expect(results.filter(isPlan).length).toBeGreaterThanOrEqual(1);
      expect(await notifications().countDocuments({})).toBe(1);
    });

    it('stores the proposal when the row cannot be created, and never calls a notifier', async () => {
      const admin = await makeUser(crowi);
      const send = jest.fn().mockResolvedValue(undefined);
      const host = crowi as unknown as { pluginRegistries?: unknown };
      const registries = host.pluginRegistries;
      host.pluginRegistries = { active: { notifiers: [{ send }] } };
      try {
        planOf(await proposeAccessChange(crowi, tokenPrincipal(admin._id), { command: roleCreate() }, key()));
        expect(await notifications().countDocuments({})).toBe(1);

        jest.spyOn(crowi.model('Notification'), 'createForAccessChange').mockRejectedValue(new Error('insert failed'));
        const stored = planOf(await proposeAccessChange(crowi, tokenPrincipal(admin._id), { command: roleCreate() }, key()));
        expect(stored.state).toBe('proposed');
        expect(await plans().countDocuments({})).toBe(2);
        expect(await notifications().countDocuments({})).toBe(1);
        expect(send).not.toHaveBeenCalled();
      } finally {
        host.pluginRegistries = registries;
      }
    });
  });

  describe('replay and idempotency (AC-05)', () => {
    it('returns the stored plan for the same key after the world changed, and refuses another request with the key', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const roleId = await makeRole(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('role', roleId, 'read')]);
      const command = replace(pageId, [binding('user', alice._id, 'manage'), binding('role', roleId, 'edit')]);
      const preview = (await previewAccessChange(crowi, principal(alice._id), { command })) as Exclude<
        Awaited<ReturnType<typeof previewAccessChange>>,
        AccessChangeRefusal
      >;
      const k = key();
      const first = planOf(await proposeAccessChange(crowi, principal(alice._id), { command, previewDigest: preview.previewDigest }, k));
      await joinRole(crowi, roleId, bob._id);
      const again = planOf(await proposeAccessChange(crowi, principal(alice._id), { command, previewDigest: preview.previewDigest }, k));
      expect(again).toMatchObject({ planId: first.planId, replay: true, digest: first.digest });
      expect(await plans().countDocuments({})).toBe(1);

      const other = refusalOf(await proposeAccessChange(crowi, principal(alice._id), { command: replace(pageId, [binding('user', alice._id, 'manage')]) }, k));
      expect([other.code, other.details]).toEqual(['IDEMPOTENCY_KEY_CONFLICT', { creationKey: k }]);
    });

    it('collapses concurrent identical requests into one row', async () => {
      const alice = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')]);
      const command = replace(pageId, [binding('user', alice._id, 'manage')]);
      const k = key();
      const results = await Promise.all([
        proposeAccessChange(crowi, principal(alice._id), { command }, k),
        proposeAccessChange(crowi, principal(alice._id), { command }, k),
      ]);
      // One of them may find the evaluation slot busy; every other answer names the same plan.
      const stored = results.filter(isPlan);
      expect(stored.length).toBeGreaterThanOrEqual(1);
      expect(new Set(stored.map((p) => p.planId)).size).toBe(1);
      expect(await plans().countDocuments({})).toBe(1);
    });

    it('decides a restore plan by the operation it restores alone', async () => {
      const admin = await makeUser(crowi);
      const asAdmin = principal(admin._id, { admin: true });
      const a = key();
      const first = planOf(
        await proposeAccessChange(crowi, asAdmin, { command: { kind: 'role.create', values: { displayName: `r ${seq++}` } } }, a, {
          restoreOfOperationId: hexOf(newId()),
        }),
      );
      expect(first.restoreOfOperationId).not.toBeNull();
      const operationId = first.restoreOfOperationId as string;
      const sameOperation = planOf(
        await proposeAccessChange(crowi, asAdmin, { command: { kind: 'role.create', values: { displayName: `different ${seq++}` } } }, a, {
          restoreOfOperationId: operationId,
        }),
      );
      expect([sameOperation.planId, sameOperation.replay]).toEqual([first.planId, true]);
      const otherOperation = refusalOf(
        await proposeAccessChange(crowi, asAdmin, { command: { kind: 'role.create', values: { displayName: `r ${seq++}` } } }, a, {
          restoreOfOperationId: hexOf(newId()),
        }),
      );
      expect(otherOperation.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
      const ordinary = refusalOf(await proposeAccessChange(crowi, asAdmin, { command: { kind: 'role.create', values: { displayName: `r ${seq++}` } } }, a));
      expect(ordinary.code).toBe('IDEMPOTENCY_KEY_CONFLICT');
    });

    it('refuses a malformed key and a stale preview digest, storing nothing', async () => {
      const alice = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')]);
      const command = replace(pageId, [binding('user', alice._id, 'manage')]);
      expect(refusalOf(await proposeAccessChange(crowi, principal(alice._id), { command }, 'short')).code).toBe('VALIDATION_ERROR');
      const stale = refusalOf(await proposeAccessChange(crowi, principal(alice._id), { command, previewDigest: 'f'.repeat(64) }, key()));
      expect(stale.code).toBe('PLAN_STALE');
      expect(await plans().countDocuments({})).toBe(0);
    });
  });

  describe('validation and target checks (AC-07)', () => {
    it('reports an inactive principal by index and an unknown target as the not-found it is', async () => {
      const alice = await makeUser(crowi);
      const suspended = await makeUser(crowi, { status: crowi.model('User').STATUS_SUSPENDED });
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage')]);
      const invalid = refusalOf(
        await proposeAccessChange(
          crowi,
          principal(alice._id),
          { command: replace(pageId, [binding('user', alice._id, 'manage'), binding('user', suspended._id, 'read')]) },
          key(),
        ),
      );
      expect([invalid.code, invalid.details]).toEqual(['VALIDATION_ERROR', { fieldErrors: { 'bindings.1': ['inactive-principal'] }, formErrors: [] }]);

      const admin = principal(alice._id, { admin: true });
      expect(
        refusalOf(await previewAccessChange(crowi, admin, { command: { kind: 'role.update', roleId: hexOf(newId()), values: { displayName: 'x' } } })).code,
      ).toBe('NOT_FOUND');
      expect(
        refusalOf(
          await previewAccessChange(crowi, admin, { command: { kind: 'membership.add', roleId: hexOf(await makeRole(crowi)), userId: hexOf(newId()) } }),
        ).code,
      ).toBe('NOT_FOUND');
      expect(refusalOf(await previewAccessChange(crowi, principal(alice._id), { command: { kind: 'role.delete', roleId: hexOf(newId()) } })).code).toBe(
        'ADMIN_REQUIRED',
      );
      expect(refusalOf(await previewAccessChange(crowi, admin, { command: replace(newId(), [binding('user', alice._id, 'manage')]) })).code).toBe(
        'PAGE_NOT_FOUND',
      );
    });

    it('answers a redirect stub as a missing Page and the top page as ROOT_PAGE_FOLLOWS_DEFAULT', async () => {
      const alice = await makeUser(crowi);
      const root = await readPolicyByScope(crowi, { kind: 'root' });
      const stub = await pageUnder(root, { path: `/authz-stub-${seq++}`, redirectTo: '/somewhere' });
      expect(refusalOf(await previewAccessChange(crowi, principal(alice._id), { command: replace(stub, [binding('user', alice._id, 'manage')]) })).code).toBe(
        'PAGE_NOT_FOUND',
      );
      const rootManage = await publishPolicy(crowi, [binding('user', alice._id, 'manage')], { kind: 'page', anchorPageId: newId() });
      const top = await pageUnder(rootManage, { path: '/' });
      expect(refusalOf(await previewAccessChange(crowi, principal(alice._id), { command: replace(top, [binding('user', alice._id, 'manage')]) })).code).toBe(
        'ROOT_PAGE_FOLLOWS_DEFAULT',
      );
    });

    it('stores what an existing command would reject at run time, and a change that changes nothing as unapprovable', async () => {
      const admin = await makeUser(crowi);
      const member = await makeUser(crowi, { status: crowi.model('User').STATUS_SUSPENDED });
      const roleId = await makeRole(crowi);
      await joinRole(crowi, roleId, member._id);
      const asAdmin = principal(admin._id, { admin: true });

      const removal = planOf(
        await proposeAccessChange(crowi, asAdmin, { command: { kind: 'membership.remove', roleId: hexOf(roleId), userId: hexOf(member._id) } }, key()),
      );
      expect(removal.details?.diff).toMatchObject({ kind: 'membership', roleIds: { before: [hexOf(roleId)], after: [] } });
      expect(removal.details?.approvable).toBe(true);

      const noop = planOf(
        await proposeAccessChange(crowi, asAdmin, { command: { kind: 'membership.add', roleId: hexOf(roleId), userId: hexOf(member._id) } }, key()),
      );
      expect(noop.details).toMatchObject({ hasChanges: false, approvable: false });
      expect(noop.details?.impact.blockers).toEqual([{ code: 'NO_CHANGES' }]);

      const duplicate = planOf(await proposeAccessChange(crowi, asAdmin, { command: { kind: 'role.create', values: { displayName: 'everyone' } } }, key()));
      expect(duplicate.details?.approvable).toBe(true);
      const preview = await previewAccessChange(crowi, asAdmin, { command: { kind: 'membership.add', roleId: hexOf(roleId), userId: hexOf(admin._id) } });
      expect(isPlan(preview)).toBe(true);
      expect(await plans().countDocuments({})).toBe(3);
    });

    it('stores a plan blocked by a limit as unapprovable instead of reading past the limit', async () => {
      const alice = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')]);
      const User = crowi.model('User');
      const tag = `bulk${Date.now().toString(36)}`;
      await User.collection.insertMany(
        Array.from({ length: 502 }, (_, i) => ({
          name: `bulk ${i}`,
          username: `${tag}x${i}`,
          email: `${tag}x${i}@example.com`,
          status: User.STATUS_ACTIVE,
        })),
      );
      try {
        const plan = planOf(
          await proposeAccessChange(crowi, principal(alice._id), { command: replace(pageId, [binding('user', alice._id, 'manage')]) }, key()),
        );
        expect(plan.details).toMatchObject({ approvable: false, impact: { complete: false, truncated: true } });
        expect(plan.details?.impact.blockers).toContainEqual({ code: 'IMPACT_INCOMPLETE', limit: 'activeUsers' });
        expect(plan.details?.impact.counts.usersLosingRead).toBeNull();
      } finally {
        await User.collection.deleteMany({ username: new RegExp(`^${tag}x`) });
      }
    }, 30_000);
  });

  describe('manager guard (AC-11)', () => {
    it('refuses a non-admin whose new bindings name no active exact-user manager, whoever is in a Role', async () => {
      const alice = await makeUser(crowi);
      const bob = await makeUser(crowi);
      const roleId = await makeRole(crowi);
      const { pageId, head } = await ownedPage([binding('user', alice._id, 'manage'), binding('role', roleId, 'read')]);
      const finder = jest.spyOn(stateModule, 'findActiveRoleManageWitness');
      for (const member of [bob, null]) {
        if (member) await joinRole(crowi, roleId, member._id);
        const refused = refusalOf(
          await proposeAccessChange(crowi, principal(alice._id), { command: replace(pageId, [binding('role', roleId, 'manage')]) }, key()),
        );
        expect([refused.code, refused.details]).toEqual([
          'NO_ACTIONABLE_MANAGER',
          { blockers: [{ code: 'NO_ACTIONABLE_MANAGER', reason: 'no-exact-user-manager', policyId: hexOf(head._id) }] },
        ]);
      }
      expect(finder).not.toHaveBeenCalled();
      expect(await plans().countDocuments({})).toBe(0);
    });

    it('refuses an admin transition to nobody with the finder the executing path uses, and reports an already-empty policy', async () => {
      const alice = await makeUser(crowi);
      const roleId = await makeRole(crowi);
      await joinRole(crowi, roleId, alice._id);
      const { pageId, head } = await ownedPage([binding('role', roleId, 'manage')]);
      const asAdmin = principal(alice._id, { admin: true });
      const refused = refusalOf(await proposeAccessChange(crowi, asAdmin, { command: replace(pageId, [binding('role', roleId, 'read')]) }, key()));
      expect([refused.code, refused.details]).toEqual([
        'NO_ACTIONABLE_MANAGER',
        { blockers: [{ code: 'NO_ACTIONABLE_MANAGER', reason: 'transition', policyId: hexOf(head._id) }] },
      ]);

      const preview = await previewAccessChange(crowi, asAdmin, { command: replace(pageId, [binding('role', roleId, 'read')]) });
      expect(isPlan(preview) && (preview as { approvable?: boolean }).approvable).toBe(false);
      expect((preview as { impact: { blockers: unknown[] } }).impact.blockers).toHaveLength(1);
      expect(await plans().countDocuments({})).toBe(0);
    });
  });

  describe('quota (AC-12)', () => {
    it('refuses the 21st waiting plan of one proposer', async () => {
      const admin = await makeUser(crowi);
      const asAdmin = principal(admin._id, { admin: true });
      for (let i = 0; i < 20; i++) {
        planOf(await proposeAccessChange(crowi, asAdmin, { command: { kind: 'role.create', values: { displayName: `quota ${seq}-${i}` } } }, key()));
      }
      const refused = refusalOf(
        await proposeAccessChange(crowi, asAdmin, { command: { kind: 'role.create', values: { displayName: 'one too many' } } }, key()),
      );
      expect(refused.code).toBe('PLAN_LIMIT_EXCEEDED');
      expect(typeof refused.details?.retryAt).toBe('string');
      expect(await plans().countDocuments({})).toBe(20);
    }, 30_000);
  });

  describe('status and apply (AC-04, AC-06)', () => {
    const stored = async () => {
      const alice = await makeUser(crowi);
      const { pageId } = await ownedPage([binding('user', alice._id, 'manage'), binding('linkClaimant', '*', 'read')]);
      const plan = planOf(await proposeAccessChange(crowi, principal(alice._id), { command: replace(pageId, [binding('user', alice._id, 'manage')]) }, key()));
      return { alice, pageId, plan };
    };

    it('hides the plan from anyone but its proposer with the same 404 an unknown id gets, before the scope is looked at', async () => {
      const { plan } = await stored();
      const stranger = await makeUser(crowi);
      const noScope = principal(stranger._id, { scopes: new Set<Scope>() });
      for (const id of [plan.planId, hexOf(newId())]) {
        expect(refusalOf(await readAccessChangeStatus(crowi, noScope, id)).code).toBe('NOT_FOUND');
        expect(refusalOf(await applyAccessChangeRequest(crowi, noScope, id)).code).toBe('NOT_FOUND');
      }
    });

    it('asks for the scope of the command kind once the plan is visible', async () => {
      const { alice, plan } = await stored();
      const readOnly = principal(alice._id, { scopes: new Set<Scope>(['pages:read']) });
      const refused = refusalOf(await readAccessChangeStatus(crowi, readOnly, plan.planId));
      expect([refused.code, refused.details]).toEqual(['INSUFFICIENT_SCOPE', { requiredScope: 'page-access:propose' }]);
      expect(refusalOf(await applyAccessChangeRequest(crowi, readOnly, plan.planId)).code).toBe('INSUFFICIENT_SCOPE');
    });

    it('answers APPROVAL_REQUIRED for a proposed plan and reads it back unchanged', async () => {
      const { alice, plan } = await stored();
      const applied = refusalOf(await applyAccessChangeRequest(crowi, principal(alice._id), plan.planId));
      expect([applied.code, applied.details?.planId]).toEqual(['APPROVAL_REQUIRED', plan.planId]);
      const status = planOf(await readAccessChangeStatus(crowi, principal(alice._id), plan.planId));
      expect(status).toMatchObject({ planId: plan.planId, state: 'proposed', replay: false, digest: plan.digest });
      expect(status.details).toEqual(plan.details);
    });

    it('projects an elapsed plan as expired without writing, and writes the expiry only when asked to apply', async () => {
      const { alice, plan } = await stored();
      await plans().updateOne({ _id: newObjectId(plan.planId) }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
      const status = planOf(await readAccessChangeStatus(crowi, principal(alice._id), plan.planId));
      expect(status.state).toBe('expired');
      expect((await plans().findOne({ _id: newObjectId(plan.planId) }))?.state).toBe('proposed');
      expect(refusalOf(await applyAccessChangeRequest(crowi, principal(alice._id), plan.planId)).code).toBe('PLAN_EXPIRED');
      expect((await plans().findOne({ _id: newObjectId(plan.planId) }))?.state).toBe('expired');
    });

    it('keeps the status but drops the evaluation once the proposer lost MANAGE', async () => {
      const { alice, pageId, plan } = await stored();
      const demoted = await publishPolicy(crowi, [binding('user', alice._id, 'read')], { kind: 'page', anchorPageId: newId() });
      await collectionOf('pages').updateOne({ _id: pageId }, { $set: { effectiveAccessPolicyId: demoted._id } });
      const status = planOf(await readAccessChangeStatus(crowi, principal(alice._id), plan.planId));
      expect(status).toMatchObject({ planId: plan.planId, state: 'proposed', details: null });
    });
  });
});

const newObjectId = (hex: string): Types.ObjectId => new Types.ObjectId(hex);
