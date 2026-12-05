import type { Types } from 'mongoose';
import { ensureAccessPolicyBootstrap } from 'src/service/page-access/access-policy-bootstrap';
import { setRequestAuthorityForTests } from 'src/service/page-authorization-evaluator';
import {
  binding,
  claimPageFor,
  clearCollections,
  collectionOf,
  hexOf,
  insertBulkPolicies,
  joinRole,
  makeRole,
  makeUser,
  newId,
  pageUnder,
  publishPolicy,
} from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { ALL_SCOPES } from '@crowi/api-contract';
import { projectSelfPageAccess, projectSelfRootAccess, readSelfAccessOverview, SelfAccessReadError } from './self-access';

const web = { kind: 'web' as const, scopes: new Set<string>(ALL_SCOPES) };
const patRead = { kind: 'pat' as const, scopes: new Set<string>(['pages:read']) };

const run = async (actor: Types.ObjectId, extra: { after?: Types.ObjectId; limit?: number; credential?: typeof web | typeof patRead } = {}) => {
  const result = await readSelfAccessOverview(crowi, { actorId: actor, credential: extra.credential ?? web, after: extra.after, limit: extra.limit });
  if (result.kind !== 'ok') throw new Error(`unexpected ${result.kind}`);
  return result.body;
};

const anchor = async (bindings: Parameters<typeof publishPolicy>[1], fields: Record<string, unknown> = {}) => {
  const id = newId();
  const head = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: id });
  await pageUnder(head, { _id: id, path: `/authz-sa-${hexOf(id)}`, ...fields });
  return { id, head };
};

describe('self access overview', () => {
  let actor: Types.ObjectId;

  beforeEach(async () => {
    setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    actor = (await makeUser(crowi))._id;
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    setRequestAuthorityForTests(crowi, null);
    await clearCollections(
      'authorizationoperations',
      'userauthorizationstates',
      'rolememberships',
      'pageaccesspolicies',
      'pageaccessgrants',
      'pageaccesssnapshotmanifests',
      'pagelinkclaims',
    );
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    await ensureAccessPolicyBootstrap(crowi);
    await collectionOf('pages').deleteMany({ path: /^\/authz-/ });
  });

  describe('own bindings once', () => {
    it('returns the caller and the caller Roles, once per policy, and nobody else', async () => {
      const a = await makeRole(crowi, 'a');
      const b = await makeRole(crowi, 'b');
      const other = await makeRole(crowi, 'other');
      const stranger = (await makeUser(crowi))._id;
      await joinRole(crowi, a, actor);
      await joinRole(crowi, b, actor);
      const everyone = (await collectionOf('roles').findOne({ normalizedName: 'everyone' }))!._id;
      const { head } = await anchor([
        binding('role', a, 'read'),
        binding('role', b, 'comment'),
        binding('role', everyone, 'read'),
        binding('role', other, 'manage'),
        binding('user', actor, 'edit'),
        binding('user', stranger, 'manage'),
        binding('linkClaimant', '*', 'read'),
      ]);
      const body = await run(actor);
      expect(body.policies).toHaveLength(1);
      expect(body.policies[0].policyId).toBe(hexOf(head._id));
      expect(body.policies[0].bindings.map((x) => `${x.principalType}:${x.principalId}:${x.bindingLevel}`).sort()).toEqual(
        [`role:${hexOf(a)}:read`, `role:${hexOf(b)}:comment`, `role:${hexOf(everyone)}:read`, `user:${hexOf(actor)}:edit`].sort(),
      );
      expect(JSON.stringify(body)).not.toContain(hexOf(stranger));
      expect(JSON.stringify(body)).not.toContain(hexOf(other));
      expect(body.roles.map((r) => r.id).sort()).toEqual([hexOf(a), hexOf(b)].sort());
      expect(body.implicitRoles.map((r) => r.id)).toEqual([hexOf(everyone)]);
    });

    it('answers no policy rows for a user with no Role, and stops listing a Role the caller left', async () => {
      const team = await makeRole(crowi, 'team');
      await joinRole(crowi, team, actor);
      await anchor([binding('role', team, 'read')]);
      expect((await run(actor)).policies).toHaveLength(1);
      await collectionOf('userauthorizationstates').updateOne({ userId: actor }, { $set: { roleIds: [] } });
      const left = await run(actor);
      expect([left.roles, left.policies]).toEqual([[], []]);
    });

    it('reports an inactive caller as unavailable, not as an empty overview', async () => {
      await collectionOf('users').updateOne({ _id: actor }, { $set: { status: 3 } });
      expect((await readSelfAccessOverview(crowi, { actorId: actor, credential: web })).kind).toBe('actor-unavailable');
    });
  });

  describe('levels and the exact-page claim', () => {
    it('lets a claim raise only the claimed anchor Page, never the root or the bindings', async () => {
      const claimant = await anchor([binding('linkClaimant', '*', 'edit'), binding('role', await makeRole(crowi, 'x'), 'read')]);
      const roleless = await anchor([binding('user', actor, 'read'), binding('linkClaimant', '*', 'edit')]);
      await claimPageFor(crowi, actor, claimant.id);
      const body = await run(actor);
      // The user binding is the caller's only binding on `roleless`; the claim never replaces an exact user binding.
      const row = body.policies.find((p) => p.policyId === hexOf(roleless.head._id))!;
      expect([row.accountLevel, row.bindings.map((x) => x.principalType)]).toEqual(['read', ['user']]);
      expect(JSON.stringify(body)).not.toContain('linkClaimant');
    });

    it('applies the credential to operations while the bound level stays stored', async () => {
      const { head } = await anchor([binding('user', actor, 'manage')]);
      const full = (await run(actor)).policies.find((p) => p.policyId === hexOf(head._id))!;
      expect([full.accountLevel, full.effectiveLevel, full.operations.editContent]).toEqual(['manage', 'manage', true]);
      const narrow = (await run(actor, { credential: patRead })).policies.find((p) => p.policyId === hexOf(head._id))!;
      expect([
        narrow.accountLevel,
        narrow.effectiveLevel,
        narrow.operations.readContent,
        narrow.operations.editContent,
        narrow.operations.changePolicy,
      ]).toEqual(['manage', 'read', true, false, false]);
    });
  });

  describe('explicit eligibility adapters', () => {
    it('Page eligibility drives operations; root uses a fixed one and never derives createPage from a Page', () => {
      const none = { readContent: false, addComment: false, editContent: false, revertRevision: false, writeAttachments: false, changePolicy: false };
      expect(
        projectSelfPageAccess({ accountLevel: 'manage', credential: web, eligibility: { ...none, readContent: true, changePolicy: false } }).operations,
      ).toMatchObject({
        readContent: true,
        changePolicy: false,
      });
      expect(projectSelfRootAccess('manage', patRead)).toEqual({ effectiveLevel: 'read', operations: { createPage: false } });
      expect(projectSelfRootAccess('edit', { kind: 'pat', scopes: new Set(['pages:write']) })).toEqual({
        effectiveLevel: 'edit',
        operations: { createPage: true },
      });
      expect(projectSelfRootAccess('none', web)).toEqual({ effectiveLevel: 'none', operations: { createPage: false } });
    });
  });

  describe('retained policy is not current usage', () => {
    it('drops a policy whose Page now follows the root, keeps another anchor, and does not consume a retry', async () => {
      const team = await makeRole(crowi, 'retained');
      await joinRole(crowi, team, actor);
      const released = await anchor([binding('role', team, 'edit')]);
      const kept = await anchor([binding('role', team, 'read')]);
      const root = await collectionOf('pageaccesspolicies').findOne({ scopeKey: 'root' });
      await collectionOf('pages').updateOne({ _id: released.id }, { $set: { effectiveAccessPolicyId: root!._id } });

      const spy = jest.spyOn(Date, 'now');
      const body = await run(actor, { limit: 1 });
      spy.mockRestore();
      expect(body.policies.map((p) => p.policyId)).toEqual([hexOf(kept.head._id)]);
      expect(body.next).toBeNull();

      // Pointing it back reinstalls the policy as the current usage.
      await collectionOf('pages').updateOne({ _id: released.id }, { $set: { effectiveAccessPolicyId: released.head._id } });
      expect((await run(actor)).policies.map((p) => p.policyId).sort()).toEqual([hexOf(kept.head._id), hexOf(released.head._id)].sort());
    });

    it('fails with unavailable, not a partial success, when an applied policy cannot be evaluated', async () => {
      const team = await makeRole(crowi, 'broken');
      await joinRole(crowi, team, actor);
      const released = await anchor([binding('role', team, 'edit')]);
      const other = await anchor([binding('role', team, 'read')]);
      await collectionOf('pages').updateOne({ _id: released.id }, { $set: { effectiveAccessPolicyId: other.head._id } });
      await collectionOf('pageaccesspolicies').updateOne({ _id: other.head._id }, { $set: { authorizationEpoch: 0 } });
      await expect(readSelfAccessOverview(crowi, { actorId: actor, credential: web })).rejects.toMatchObject({ code: 'unavailable' });
    });

    it('reads a readable anchor whose stored row has no status or grant like a normal one', async () => {
      const team = await makeRole(crowi, 'defaults');
      await joinRole(crowi, team, actor);
      const { id, head } = await anchor([binding('role', team, 'edit')]);
      await collectionOf('pages').updateOne({ _id: id }, { $unset: { status: '', grant: '' } });
      const body = await run(actor);
      expect(body.policies.map((p) => [p.policyId, p.accountLevel])).toEqual([[hexOf(head._id), 'edit']]);
    });
  });

  describe('paging', () => {
    it('pages through hidden runs without repeating or dropping a readable row', async () => {
      const team = await makeRole(crowi, 'paging');
      await joinRole(crowi, team, actor);
      const hidden = await insertBulkPolicies(250, [{ principalType: 'role', principalId: hexOf(team), level: 'read' }]);
      expect(hidden).toHaveLength(250);
      const rows: string[] = [];
      for (let i = 0; i < 5; i++) rows.push(hexOf((await anchor([binding('role', team, 'read')])).head._id));
      const seen: string[] = [];
      let after: Types.ObjectId | undefined;
      for (let guard = 0; guard < 10; guard++) {
        const body = await run(actor, { limit: 2, after });
        seen.push(...body.policies.map((p) => p.policyId));
        if (!body.next) break;
        after = (await import('mongoose')).Types.ObjectId.createFromHexString(body.next);
      }
      expect([...seen].sort()).toEqual([...rows].sort());
      expect(new Set(seen).size).toBe(seen.length);
    });

    it('answers 503-class budget failure past the candidate ceiling, never a partial page', async () => {
      const team = await makeRole(crowi, 'ceiling');
      await joinRole(crowi, team, actor);
      await insertBulkPolicies(120, [{ principalType: 'role', principalId: hexOf(team), level: 'read' }]);
      await expect(readSelfAccessOverview(crowi, { actorId: actor, credential: web }, { maxCandidates: 100 })).rejects.toMatchObject({ code: 'budget' });
      await expect(readSelfAccessOverview(crowi, { actorId: actor, credential: web }, { deadlineMs: Date.now() - 1 })).rejects.toBeInstanceOf(
        SelfAccessReadError,
      );
    });
  });

  describe('request-local revalidation', () => {
    // Moves the root head right after the candidate scan of each of the first `times` attempts, the way a concurrent
    // policy edit would: the attempt's own captured root no longer matches at the final check.
    let epoch = 10;
    const moveRootAfterScan = (times: number) => {
      const mongoose = jest.requireActual('mongoose') as typeof import('mongoose');
      const original = mongoose.Query.prototype.exec;
      let remaining = times;
      const spy = jest.spyOn(mongoose.Query.prototype, 'exec').mockImplementation(async function (
        this: import('mongoose').Query<unknown, unknown>,
        ...args: unknown[]
      ) {
        const result = await (original as (...a: unknown[]) => Promise<unknown>).apply(this, args);
        const filter = this.getFilter() as Record<string, unknown>;
        if ((this as unknown as { model: { modelName: string } }).model.modelName === 'PageAccessPolicy' && 'headPrincipals' in filter && remaining > 0) {
          remaining--;
          await collectionOf('pageaccesspolicies').updateOne({ scopeKey: 'root' }, { $set: { authorizationEpoch: ++epoch } });
        }
        return result;
      } as never);
      return () => spy.mockRestore();
    };

    it('discards a moved attempt and succeeds on the next, but answers stale when no attempt settles', async () => {
      const team = await makeRole(crowi, 'revalidate');
      await joinRole(crowi, team, actor);
      const { head } = await anchor([binding('role', team, 'read')]);

      const restoreOnce = moveRootAfterScan(1);
      try {
        expect((await run(actor)).policies.map((p) => p.policyId)).toEqual([hexOf(head._id)]);
      } finally {
        restoreOnce();
      }

      const restoreAlways = moveRootAfterScan(3);
      try {
        await expect(readSelfAccessOverview(crowi, { actorId: actor, credential: web })).rejects.toMatchObject({ code: 'stale' });
      } finally {
        restoreAlways();
      }
    });
  });
});
