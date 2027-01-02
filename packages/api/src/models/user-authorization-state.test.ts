import mongoose, { type Types } from 'mongoose';
import {
  binding,
  captureQueries,
  clearCollections,
  collectionOf,
  expectRedactedOperationalError,
  failQueriesOf,
  hexOf,
  makeUser,
  newDriverFailure,
  newId,
  publishPolicy,
  readPreferenceMode,
} from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import { createRole } from './role';
import { addRoleMembership } from './role-membership';
import { addPageLinkClaim } from './page-link-claim';
import * as stateModule from './user-authorization-state';
import {
  type AcceptedActorCas,
  assessManagerLoss,
  compareAndSetClaims,
  compareAndSetRoleIds,
  findActiveEveryoneManageWitness,
  findActiveRoleManageWitness,
  readUserAuthorizationState,
  reconcileActorRelations,
} from './user-authorization-state';

const states = () => collectionOf('userauthorizationstates');
const memberships = () => collectionOf('rolememberships');
const claims = () => collectionOf('pagelinkclaims');

const accepted = (result: { kind: string; accepted?: AcceptedActorCas }): AcceptedActorCas => {
  if (result.kind !== 'accepted' || !result.accepted) throw new Error(`expected accepted, got ${result.kind}`);
  return result.accepted;
};

const makeRole = async (name: string): Promise<Types.ObjectId> => {
  const created = await createRole(crowi, { displayName: `${name} ${hexOf(newId())}` });
  if (created.kind !== 'created') throw new Error('role fixture not created');
  return created.role._id;
};

const addMember = async (roleId: Types.ObjectId, userId: Types.ObjectId): Promise<void> => {
  const state = await readUserAuthorizationState(crowi, userId);
  accepted(
    await compareAndSetRoleIds(crowi, {
      kind: 'add-only',
      operationId: newId(),
      userId,
      expectedGeneration: state.generation,
      next: [...state.roleIds, roleId],
    }),
  );
};

describe('UserAuthorizationState', () => {
  afterEach(async () => {
    await clearCollections(
      'userauthorizationstates',
      'rolememberships',
      'pagelinkclaims',
      'pageaccesspolicies',
      'pageaccessgrants',
      'pageaccesssnapshotmanifests',
    );
    await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
    // The boot policy is gone with the collections above; the roles collection keeps `everyone` for the next test.
  });

  describe('reads and the missing row', () => {
    it('returns the canonical generation zero empty snapshot for a missing row without inserting one', async () => {
      const user = await makeUser(crowi);
      const snapshot = await readUserAuthorizationState(crowi, user._id);
      expect(snapshot).toEqual({ userId: user._id, generation: 0, roleIds: [], claims: [] });
      expect(Object.isFrozen(snapshot)).toBe(true);
      expect(await states().countDocuments({ userId: user._id })).toBe(0);

      // Creating a user never creates a state row either: the row is lazy.
      await makeUser(crowi);
      expect(await states().countDocuments({})).toBe(0);
    });

    it('keeps policy and actor schemas marker-free while Page transition has operation kind and immutable fence', () => {
      const forbidden = ['readClaims', 'transition', 'owner', 'token'];
      for (const name of ['PageAccessPolicy', 'UserAuthorizationState']) {
        const paths = Object.keys(mongoose.model(name).schema.paths);
        for (const key of forbidden) expect(paths.filter((p) => p.toLowerCase().includes(key.toLowerCase()))).toEqual([]);
      }
      const pageSchema = mongoose.model('Page').schema;
      const pagePaths = Object.keys(pageSchema.paths);
      const marker = pageSchema.path('accessPolicyTransition') as unknown as { schema: mongoose.Schema };
      expect(Object.keys(marker.schema.paths)).toEqual(expect.arrayContaining(['operationId', 'kind', 'fence', 'sourceDigestInputs']));
      expect(pagePaths).not.toContain('accessReadClaims');
    });
  });

  describe('compare-and-set', () => {
    it('returns accepted actor cas capabilities for generation zero and later idempotent replays but not stale or rejected results', async () => {
      const user = await makeUser(crowi);
      const roleA = await makeRole('a');
      const roleB = await makeRole('b');

      const operationId = newId();
      const first = await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId, userId: user._id, expectedGeneration: 0, next: [roleA] });
      expect(first).toMatchObject({ kind: 'accepted', accepted: { userId: user._id, generation: 1, kind: 'roleIds' } });
      expect(accepted(first).target.map((t) => hexOf(t as Types.ObjectId))).toEqual([hexOf(roleA)]);

      // Replay of the same generation-zero change by the same operation: accepted again, with the same capability shape.
      const replay = await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId, userId: user._id, expectedGeneration: 0, next: [roleA] });
      expect(replay).toMatchObject({ kind: 'accepted', accepted: { generation: 1, kind: 'roleIds' } });
      // The same change from another operation is not a replay of this one.
      expect(await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 0, next: [roleA] })).toEqual({
        kind: 'stale',
        generation: 1,
      });

      // A different change from the stale generation is stale and carries no capability.
      const stale = await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 0, next: [roleB] });
      expect(stale).toEqual({ kind: 'stale', generation: 1 });
      expect('accepted' in stale).toBe(false);

      // A rejected result has no capability either.
      const rejected = await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 1, next: [roleB] });
      expect(rejected).toEqual({ kind: 'rejected', reason: 'not-a-superset' });
      expect('accepted' in rejected).toBe(false);

      // The capability is exactly what the relation API consumes; a forged one is refused before any write.
      await expect(
        addRoleMembership(crowi, { roleId: roleA, accepted: { userId: user._id, generation: 1, kind: 'roleIds', target: [roleA] } as never }),
      ).rejects.toThrow();
      expect(await memberships().countDocuments({})).toBe(0);
    });

    it('converges generation zero concurrent first cas to one winner and one accepted replay for the same next set and one stale result for a different next set', async () => {
      const user = await makeUser(crowi);
      const roleA = await makeRole('a');
      const roleB = await makeRole('b');

      // The two identical calls are one operation resent; the third is another operation.
      const operationId = newId();
      const results = await Promise.all([
        compareAndSetRoleIds(crowi, { kind: 'add-only', operationId, userId: user._id, expectedGeneration: 0, next: [roleA] }),
        compareAndSetRoleIds(crowi, { kind: 'add-only', operationId, userId: user._id, expectedGeneration: 0, next: [roleA] }),
        compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 0, next: [roleB] }),
      ]);
      expect(await states().countDocuments({ userId: user._id })).toBe(1);
      const row = await states().findOne({ userId: user._id });
      expect(row?.generation).toBe(1);
      const winnerRoles = (row?.roleIds as Types.ObjectId[]).map(hexOf);
      expect(winnerRoles).toHaveLength(1);

      for (const [index, result] of results.entries()) {
        const next = index === 2 ? hexOf(roleB) : hexOf(roleA);
        if (next === winnerRoles[0]) expect(result.kind).toBe('accepted');
        else expect(result).toEqual({ kind: 'stale', generation: 1 });
      }
      expect(results.filter((r) => r.kind === 'accepted').length).toBeGreaterThanOrEqual(1);
    });

    it('classifies a generation greater than zero matched zero as accepted replay only for the same next set and otherwise as stale', async () => {
      const user = await makeUser(crowi);
      const roleA = await makeRole('a');
      const roleB = await makeRole('b');
      const roleC = await makeRole('c');
      accepted(await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 0, next: [roleA] }));

      const operationId = newId();
      const applied = await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId, userId: user._id, expectedGeneration: 1, next: [roleA, roleB] });
      expect(accepted(applied).generation).toBe(2);

      // The same call again matches nothing (the row is at generation 2) and re-reads generation 2 with its own receipt.
      const replay = await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId, userId: user._id, expectedGeneration: 1, next: [roleA, roleB] });
      expect(accepted(replay).generation).toBe(2);
      expect(
        accepted(replay)
          .target.map((t) => hexOf(t as Types.ObjectId))
          .sort(),
      ).toEqual([hexOf(roleA), hexOf(roleB)].sort());

      // A different set from the stale generation is stale, reporting the current generation.
      expect(
        await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 1, next: [roleA, roleC] }),
      ).toEqual({
        kind: 'stale',
        generation: 2,
      });
      // A generation that never existed is stale too.
      expect(
        await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 9, next: [roleA, roleB] }),
      ).toEqual({
        kind: 'stale',
        generation: 2,
      });
    });

    it('converges missing row concurrent stale and idempotent claim CAS without bypassing the cap', async () => {
      const user = await makeUser(crowi);
      const [p1, p2] = [newId(), newId()];

      const [a, b] = await Promise.all([
        compareAndSetClaims(crowi, { userId: user._id, expectedGeneration: 0, next: [{ pageId: p1 }] }),
        compareAndSetClaims(crowi, { userId: user._id, expectedGeneration: 0, next: [{ pageId: p2 }] }),
      ]);
      expect([a.kind, b.kind].sort()).toEqual(['accepted', 'stale']);
      const winner = [a, b].find((r) => r.kind === 'accepted');
      expect(accepted(winner as never).generation).toBe(1);

      const again = await compareAndSetClaims(crowi, { userId: user._id, expectedGeneration: 1, next: [{ pageId: p1 }, { pageId: p2 }] });
      const replay = await compareAndSetClaims(crowi, { userId: user._id, expectedGeneration: 1, next: [{ pageId: p1 }, { pageId: p2 }] });
      expect(accepted(replay).generation).toBe(accepted(again).generation);

      const tooMany = Array.from({ length: 513 }, () => ({ pageId: newId() }));
      expect(await compareAndSetClaims(crowi, { userId: user._id, expectedGeneration: 2, next: tooMany })).toEqual({
        kind: 'rejected',
        reason: 'claim-limit-exceeded',
      });
      expect((await readUserAuthorizationState(crowi, user._id)).claims.length).toBe(2);
    });

    it('rejects the 65th role and 513th claim through sanctioned CAS and every public model bypass', async () => {
      const user = await makeUser(crowi);
      const roleIds = Array.from({ length: 65 }, () => newId());
      expect(await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 0, next: roleIds })).toEqual({
        kind: 'rejected',
        reason: 'role-limit-exceeded',
      });
      expect(await states().countDocuments({ userId: user._id })).toBe(0);

      expect(
        accepted(
          await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 0, next: roleIds.slice(0, 64) }),
        ).generation,
      ).toBe(1);
      expect(await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 1, next: roleIds })).toEqual({
        kind: 'rejected',
        reason: 'role-limit-exceeded',
      });

      const claimsAtCap = Array.from({ length: 512 }, () => ({ pageId: newId() }));
      expect(accepted(await compareAndSetClaims(crowi, { userId: user._id, expectedGeneration: 1, next: claimsAtCap })).generation).toBe(2);
      expect(await compareAndSetClaims(crowi, { userId: user._id, expectedGeneration: 2, next: [...claimsAtCap, { pageId: newId() }] })).toEqual({
        kind: 'rejected',
        reason: 'claim-limit-exceeded',
      });

      // No exported name is a Model, a schema, a default factory or a raw mutation entry point.
      const exported = Object.keys(stateModule);
      expect(exported.filter((name) => /^(default|UserAuthorizationState|stateSchema|compile\w*|updateOne|create|save|insert\w*)$/.test(name))).toEqual([]);
      const row = await states().findOne({ userId: user._id });
      expect(row?.roleIds).toHaveLength(64);
      expect(row?.claims).toHaveLength(512);
    });
  });

  describe('operation receipts', () => {
    it('D-3 の add / remove の自操作 replay、foreign winner、初回 insert race、assessment / confirmation 検証', async () => {
      const user = await makeUser(crowi);
      const [roleA, roleB] = [await makeRole('receipt-a'), await makeRole('receipt-b')];
      const [mine, theirs] = [newId(), newId()];

      // First insert race at generation 0: two operations submit the same set, exactly one wins.
      const race = await Promise.all([
        compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: mine, userId: user._id, expectedGeneration: 0, next: [roleA] }),
        compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: theirs, userId: user._id, expectedGeneration: 0, next: [roleA] }),
      ]);
      expect(race.map((r) => r.kind).sort()).toEqual(['accepted', 'stale']);
      const winner = race[0].kind === 'accepted' ? mine : theirs;
      const loser = winner === mine ? theirs : mine;
      // The receipt is the winner's: its resend is a replay, the loser's is not, although both asked for the same set.
      expect(
        accepted(await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: winner, userId: user._id, expectedGeneration: 0, next: [roleA] }))
          .generation,
      ).toBe(1);
      expect(await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: loser, userId: user._id, expectedGeneration: 0, next: [roleA] })).toEqual({
        kind: 'stale',
        generation: 1,
      });
      expect(await stateModule.readRoleIdsCasEvidence(crowi, { userId: user._id, operationId: winner, expectedGeneration: 0 })).toMatchObject({
        kind: 'own',
        generation: 1,
        currentGeneration: 1,
      });
      expect(await stateModule.readRoleIdsCasEvidence(crowi, { userId: user._id, operationId: loser, expectedGeneration: 0 })).toEqual({
        kind: 'foreign',
        generation: 1,
      });
      // The receipt is internal: the authoritative snapshot does not carry it.
      expect(Object.keys(await readUserAuthorizationState(crowi, user._id)).sort()).toEqual(['claims', 'generation', 'roleIds', 'userId']);

      // A removal that loses a manager needs the confirmation of exactly what it loses.
      const other = await makeUser(crowi);
      await publishPolicy(crowi, [binding('role', roleA, 'manage'), binding('user', other._id, 'read')]);
      const assessed = await assessManagerLoss(crowi, { roleId: roleA, userId: user._id, expectedGeneration: 1 });
      if (assessed.kind !== 'loss') throw new Error('expected loss');
      const removal = (operationId: Types.ObjectId, confirm: boolean) =>
        compareAndSetRoleIds(crowi, {
          kind: 'remove',
          operationId,
          userId: user._id,
          expectedGeneration: 1,
          roleId: roleA,
          assessment: assessed.assessment,
          ...(confirm ? { confirmation: { destructive: true, digest: assessed.digest } } : {}),
        });
      const [remover, rival] = [newId(), newId()];
      expect((await removal(remover, false)).kind).toBe('destructive-confirmation-required');
      expect(accepted(await removal(remover, true)).generation).toBe(2);
      // The rival from the same generation: without its own confirmation it is still asked to confirm, and with it it is
      // stale — the remover's success is never its replay, and never a confirmation on its behalf.
      expect((await removal(rival, false)).kind).toBe('destructive-confirmation-required');
      expect(await removal(rival, true)).toEqual({ kind: 'stale', generation: 2 });
      expect(await stateModule.replayRoleRemoval(crowi, { operationId: rival, userId: user._id, roleId: roleA, expectedGeneration: 1 })).toEqual({
        kind: 'not-replay',
      });
      // The remover's own replay needs no assessment and yields the capability for the recorded set.
      const replayed = await stateModule.replayRoleRemoval(crowi, { operationId: remover, userId: user._id, roleId: roleA, expectedGeneration: 1 });
      expect(replayed).toMatchObject({ kind: 'accepted', accepted: { generation: 2, kind: 'roleIds' } });

      // A claim write moves the generation on but keeps the receipt: still this operation's, now superseded.
      accepted(await compareAndSetClaims(crowi, { userId: user._id, expectedGeneration: 2, next: [{ pageId: newId() }] }));
      expect(await stateModule.readRoleIdsCasEvidence(crowi, { userId: user._id, operationId: remover, expectedGeneration: 1 })).toMatchObject({
        kind: 'own',
        generation: 2,
        currentGeneration: 3,
      });
      expect(await stateModule.replayRoleRemoval(crowi, { operationId: remover, userId: user._id, roleId: roleA, expectedGeneration: 1 })).toEqual({
        kind: 'not-replay',
      });
      // Another Role-set write replaces the receipt: from then on the remover has no evidence of its own.
      accepted(await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 3, next: [roleB] }));
      expect(await stateModule.readRoleIdsCasEvidence(crowi, { userId: user._id, operationId: remover, expectedGeneration: 1 })).toEqual({
        kind: 'foreign',
        generation: 4,
      });
    });
  });

  describe('witnesses', () => {
    it('returns null after twenty batches and one thousand role candidates without an active witness', async () => {
      const roleId = await makeRole('crowded');
      const rows = Array.from({ length: 1000 }, () => ({ userId: newId(), generation: 1, roleIds: [roleId], claims: [] }));
      await states().insertMany(rows);
      const late = await makeUser(crowi);
      await states().insertOne({ userId: late._id, generation: 1, roleIds: [roleId], claims: [] });

      const recorded = captureQueries();
      const witness = await findActiveRoleManageWitness(crowi, roleId, { excludeUserIds: [] });
      recorded.restore();
      // 1000 candidates in 20 batches of 50, none of them an active user; the 1001st is never reached.
      expect(witness).toBeNull();
      expect(recorded.records.filter((r) => r.model === 'UserAuthorizationState')).toHaveLength(20);
      expect(recorded.records.filter((r) => r.model === 'User')).toHaveLength(20);

      // Within budget the same lookup finds the witness, and an excluded user is never returned.
      await states().deleteMany({ userId: { $in: rows.slice(0, 990).map((r) => r.userId) } });
      expect(await findActiveRoleManageWitness(crowi, roleId, { excludeUserIds: [] })).toEqual({ userId: late._id });
      expect(await findActiveRoleManageWitness(crowi, roleId, { excludeUserIds: [late._id] })).toBeNull();
    });

    it('finds an everyone witness from one primary user read independent of state rows', async () => {
      const only = await makeUser(crowi);
      const recorded = captureQueries();
      const witness = await findActiveEveryoneManageWitness(crowi, { excludeUserIds: [] });
      recorded.restore();
      expect(witness).not.toBeNull();
      expect(recorded.records).toHaveLength(1);
      expect(recorded.records[0]).toMatchObject({ model: 'User', op: 'find' });
      // Excluding every active user leaves no witness.
      const active = await collectionOf('users').find({ status: 2 }).project({ _id: 1 }).toArray();
      expect(await findActiveEveryoneManageWitness(crowi, { excludeUserIds: active.map((u) => u._id as Types.ObjectId) })).toBeNull();
      expect(only._id).toBeDefined();
    });
  });

  describe('manager loss', () => {
    const setup = async () => {
      const roleId = await makeRole('managers');
      const u1 = await makeUser(crowi);
      const u2 = await makeUser(crowi);
      const other = await makeUser(crowi);
      await addMember(roleId, u1._id);
      return { roleId, u1, u2, other };
    };

    it('requires matching destructive confirmation before removing the last actionable manager and accepts the confirmed retry', async () => {
      const { roleId, u1, other } = await setup();
      // `other` is an exact-user reader, so the role is the policy's only manager.
      const head = await publishPolicy(crowi, [binding('role', roleId, 'manage'), binding('user', other._id, 'read')]);
      const state = await readUserAuthorizationState(crowi, u1._id);
      const assessed = await assessManagerLoss(crowi, { roleId, userId: u1._id, expectedGeneration: state.generation });
      expect(assessed.kind).toBe('loss');
      if (assessed.kind !== 'loss') throw new Error('unreachable');
      expect(assessed.policies).toEqual([{ policyId: head._id, anchorPageId: head.anchorPageId }]);

      const noConfirmation = await compareAndSetRoleIds(crowi, {
        kind: 'remove',
        operationId: newId(),
        userId: u1._id,
        expectedGeneration: state.generation,
        roleId,
        assessment: assessed.assessment,
      });
      expect(noConfirmation).toEqual({ kind: 'destructive-confirmation-required', digest: assessed.digest, reason: 'no-actionable-manager' });
      const declined = await compareAndSetRoleIds(crowi, {
        kind: 'remove',
        operationId: newId(),
        userId: u1._id,
        expectedGeneration: state.generation,
        roleId,
        assessment: assessed.assessment,
        confirmation: { destructive: false, digest: assessed.digest },
      });
      expect(declined.kind).toBe('destructive-confirmation-required');
      const wrongDigest = await compareAndSetRoleIds(crowi, {
        kind: 'remove',
        operationId: newId(),
        userId: u1._id,
        expectedGeneration: state.generation,
        roleId,
        assessment: assessed.assessment,
        confirmation: { destructive: true, digest: 'f'.repeat(64) as never },
      });
      expect(wrongDigest.kind).toBe('destructive-confirmation-required');
      expect((await readUserAuthorizationState(crowi, u1._id)).roleIds).toHaveLength(1);

      const confirmed = await compareAndSetRoleIds(crowi, {
        kind: 'remove',
        operationId: newId(),
        userId: u1._id,
        expectedGeneration: state.generation,
        roleId,
        assessment: assessed.assessment,
        confirmation: { destructive: true, digest: assessed.digest },
      });
      expect(accepted(confirmed).generation).toBe(state.generation + 1);
      expect((await readUserAuthorizationState(crowi, u1._id)).roleIds).toHaveLength(0);
    });

    it('classifies a repeated role removal as an accepted replay and only a further generation change as stale', async () => {
      const { roleId, u1, u2 } = await setup();
      await addMember(roleId, u2._id);
      const keep = await makeRole('keep');
      await addMember(keep, u1._id);
      await publishPolicy(crowi, [binding('role', roleId, 'manage')]);
      const state = await readUserAuthorizationState(crowi, u1._id);
      const assessed = await assessManagerLoss(crowi, { roleId, userId: u1._id, expectedGeneration: state.generation });
      const removal = {
        kind: 'remove' as const,
        operationId: newId(),
        userId: u1._id,
        expectedGeneration: state.generation,
        roleId,
        assessment: assessed.assessment,
      };

      const first = accepted(await compareAndSetRoleIds(crowi, removal));
      expect(first.generation).toBe(state.generation + 1);

      // The same input again matches nothing at the old generation, but is the very change that was accepted.
      const replay = accepted(await compareAndSetRoleIds(crowi, removal));
      expect(replay.generation).toBe(first.generation);
      expect(replay.target.map((t) => hexOf(t as Types.ObjectId))).toEqual([hexOf(keep)]);

      // Concurrent identical removals converge on one winner and one accepted replay.
      const { roleId: role2, u1: v1 } = await setup();
      const before = await readUserAuthorizationState(crowi, v1._id);
      const assessment = (await assessManagerLoss(crowi, { roleId: role2, userId: v1._id, expectedGeneration: before.generation })).assessment;
      const pairOperation = newId();
      const pair = await Promise.all(
        [0, 1].map(() =>
          compareAndSetRoleIds(crowi, {
            kind: 'remove',
            operationId: pairOperation,
            userId: v1._id,
            expectedGeneration: before.generation,
            roleId: role2,
            assessment,
          }),
        ),
      );
      expect(pair.map((r) => accepted(r).generation)).toEqual([before.generation + 1, before.generation + 1]);

      // Once anything else moved the generation on, the old input is stale rather than a replay.
      await addMember(await makeRole('later'), u1._id);
      expect(await compareAndSetRoleIds(crowi, removal)).toEqual({ kind: 'stale', generation: state.generation + 2 });
    });

    it('returns no manager loss when another actionable manager remains and lets add only cas omit an assessment', async () => {
      const { roleId, u1, u2 } = await setup();
      await addMember(roleId, u2._id);
      await publishPolicy(crowi, [binding('role', roleId, 'manage')]);
      const state = await readUserAuthorizationState(crowi, u1._id);
      const assessed = await assessManagerLoss(crowi, { roleId, userId: u1._id, expectedGeneration: state.generation });
      expect(assessed.kind).toBe('none');
      const removed = await compareAndSetRoleIds(crowi, {
        kind: 'remove',
        operationId: newId(),
        userId: u1._id,
        expectedGeneration: state.generation,
        roleId,
        assessment: assessed.assessment,
      });
      expect(accepted(removed).generation).toBe(state.generation + 1);

      // Adding needs no assessment at all.
      const other = await makeRole('extra');
      const after = await readUserAuthorizationState(crowi, u1._id);
      expect(
        accepted(
          await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: u1._id, expectedGeneration: after.generation, next: [other] }),
        ).generation,
      ).toBe(after.generation + 1);
    });

    it('reports loss when the only remaining role member carries an exact user none override on that policy', async () => {
      const { roleId, u1, u2 } = await setup();
      await addMember(roleId, u2._id);
      // u2 is still a Role member, but this policy overrides them to `none`: they cannot manage it.
      const head = await publishPolicy(crowi, [binding('role', roleId, 'manage'), binding('user', u2._id, 'none')]);
      const state = await readUserAuthorizationState(crowi, u1._id);
      const assessed = await assessManagerLoss(crowi, { roleId, userId: u1._id, expectedGeneration: state.generation });
      expect(assessed).toMatchObject({ kind: 'loss', policies: [{ policyId: head._id }] });
    });

    it('rejects a remove cas whose assessment names another role user or generation and derives the golden manager loss digest', async () => {
      const { roleId, u1, u2 } = await setup();
      const head = await publishPolicy(crowi, [binding('role', roleId, 'manage'), binding('user', u2._id, 'read')]);
      const state = await readUserAuthorizationState(crowi, u1._id);
      const assessed = await assessManagerLoss(crowi, { roleId, userId: u1._id, expectedGeneration: state.generation });
      if (assessed.kind !== 'loss') throw new Error('expected loss');

      const otherRole = await makeRole('other');
      await addMember(otherRole, u1._id);
      const fresh = await readUserAuthorizationState(crowi, u1._id);
      const base = {
        kind: 'remove' as const,
        operationId: newId(),
        roleId,
        assessment: assessed.assessment,
        confirmation: { destructive: true, digest: assessed.digest },
      };
      expect(await compareAndSetRoleIds(crowi, { ...base, userId: u2._id, expectedGeneration: state.generation })).toEqual({
        kind: 'rejected',
        reason: 'assessment-mismatch',
      });
      expect(await compareAndSetRoleIds(crowi, { ...base, userId: u1._id, expectedGeneration: fresh.generation })).toEqual({
        kind: 'rejected',
        reason: 'assessment-mismatch',
      });
      expect(await compareAndSetRoleIds(crowi, { ...base, roleId: otherRole, userId: u1._id, expectedGeneration: state.generation })).toEqual({
        kind: 'rejected',
        reason: 'assessment-mismatch',
      });
      // An assessment is only ever issued by the assessor: a lookalike object is refused.
      expect(
        await compareAndSetRoleIds(crowi, {
          ...base,
          assessment: { userId: u1._id, roleId, expectedGeneration: state.generation } as never,
          userId: u1._id,
          expectedGeneration: state.generation,
        }),
      ).toEqual({
        kind: 'rejected',
        reason: 'assessment-mismatch',
      });

      // The digest is the SHA-256 of a fixed canonical JSON array.
      const { createHash } = await import('node:crypto');
      const expected = createHash('sha256')
        .update(JSON.stringify(['manager-loss-v1', hexOf(roleId), hexOf(u1._id), state.generation, [hexOf(head._id)]]))
        .digest('hex');
      expect(assessed.digest).toBe(expected);
    });
  });

  describe('reconciliation', () => {
    it('reconciles role membership rows after a crash between the role cas and the relation write when a claim cas advanced the generation', async () => {
      const user = await makeUser(crowi);
      const roleId = await makeRole('crash');
      const page = newId();
      // The role CAS is accepted, then the process "crashes" before the relation write.
      const operationId = newId();
      accepted(await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId, userId: user._id, expectedGeneration: 0, next: [roleId] }));
      // Meanwhile a claim CAS moves the generation on, so replaying the role change is now stale.
      accepted(await compareAndSetClaims(crowi, { userId: user._id, expectedGeneration: 1, next: [{ pageId: page }] }));
      expect(await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId, userId: user._id, expectedGeneration: 0, next: [roleId] })).toEqual({
        kind: 'stale',
        generation: 2,
      });
      expect(await memberships().countDocuments({})).toBe(0);

      const result = await reconcileActorRelations(crowi, user._id);
      expect(result).toEqual({ generation: 2, roleRows: 1, claimRows: 1 });
      expect(await memberships().findOne({ roleId, userId: user._id })).toMatchObject({ present: true, actorGeneration: 2 });
      expect(await claims().findOne({ pageId: page, userId: user._id })).toMatchObject({ present: true, actorGeneration: 2 });

      // It is idempotent: a second pass has nothing left to write.
      expect(await reconcileActorRelations(crowi, user._id)).toEqual({ generation: 2, roleRows: 0, claimRows: 0 });
    });

    it('never rewrites relation rows at or above the snapshot generation during reconciliation', async () => {
      const user = await makeUser(crowi);
      const kept = await makeRole('kept');
      const stale = await makeRole('stale');
      const newer = await makeRole('newer');
      accepted(await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 0, next: [kept] }));

      // A row for a Role the snapshot lacks, older than the snapshot: it becomes a tombstone.
      await memberships().insertOne({ roleId: stale, userId: user._id, present: true, actorGeneration: 0, createdAt: new Date() });
      // A tombstone-for-a-member and a present row for a non-member, both NEWER than the snapshot: untouched.
      await memberships().insertOne({ roleId: kept, userId: user._id, present: false, actorGeneration: 5, createdAt: new Date() });
      await memberships().insertOne({ roleId: newer, userId: user._id, present: true, actorGeneration: 9, createdAt: new Date() });

      await reconcileActorRelations(crowi, user._id);
      expect(await memberships().findOne({ roleId: stale, userId: user._id })).toMatchObject({ present: false, actorGeneration: 1 });
      expect(await memberships().findOne({ roleId: kept, userId: user._id })).toMatchObject({ present: false, actorGeneration: 5 });
      expect(await memberships().findOne({ roleId: newer, userId: user._id })).toMatchObject({ present: true, actorGeneration: 9 });
    });

    it('feeds the relation writers only capabilities minted by the actor CAS', async () => {
      const user = await makeUser(crowi);
      const roleId = await makeRole('capable');
      const page = newId();
      const roleCas = accepted(
        await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: user._id, expectedGeneration: 0, next: [roleId] }),
      );
      const claimCas = accepted(await compareAndSetClaims(crowi, { userId: user._id, expectedGeneration: 1, next: [{ pageId: page }] }));
      expect(await addRoleMembership(crowi, { roleId, accepted: roleCas })).toEqual({ kind: 'applied' });
      expect(await addPageLinkClaim(crowi, { pageId: page, accepted: claimCas })).toEqual({ kind: 'applied' });
      expect(await memberships().findOne({ roleId, userId: user._id })).toMatchObject({ present: true, actorGeneration: 1 });
      expect(await claims().findOne({ pageId: page, userId: user._id })).toMatchObject({ present: true, actorGeneration: 2 });
    });
  });
});

describe('link-claim reservations and the removal barrier (RFC-0026 mutation leaf)', () => {
  const slot = (userId: Types.ObjectId, pageId: Types.ObjectId, expectedGeneration: number, sourceGeneration = 1) => ({
    userId,
    pageId,
    reservationId: newId(),
    sourceGeneration,
    expectedGeneration,
  });

  describe('A-1a/D-4a の対象claim不在でも予約除去/generation増加、unique userId初回競合、除去CASと他Page claim/予約/role更新のstale retry、予約を残した同値claims/次世代をbarrier成功と誤認しない、ack喪失とprogress未記録再開', () => {
    test('advances the generation and drops the Page reservation even with no claim, races the first insert once, and never takes a write that kept the reservation for the barrier', async () => {
      const { compareAndSetClaims, readPageLinkClaimSlotPrimary, readUserAuthorizationState, reservePageLinkClaimSlot } = stateModule;
      const page = newId();
      const otherPage = newId();
      // No actor row at all: the barrier creates it at generation 1 with no claims.
      const fresh = await makeUser(crowi);
      expect(await compareAndSetClaims(crowi, { userId: fresh._id, expectedGeneration: 0, next: [], removePageId: page })).toMatchObject({
        kind: 'accepted',
        accepted: { generation: 1 },
      });
      // Two first inserts race: one is accepted, the other is stale on the row the first made.
      const racer = await makeUser(crowi);
      const raced = await Promise.all([
        compareAndSetClaims(crowi, { userId: racer._id, expectedGeneration: 0, next: [], removePageId: page }),
        compareAndSetClaims(crowi, { userId: racer._id, expectedGeneration: 0, next: [{ pageId: otherPage }], removePageId: page }),
      ]);
      expect(raced.map((result) => result.kind).sort()).toEqual(['accepted', 'stale']);

      // A reservation for the Page and none of its claims: the barrier still drops the reservation and advances.
      const actor = await makeUser(crowi);
      const reserved = slot(actor._id, page, 0);
      expect(await reservePageLinkClaimSlot(crowi, reserved)).toMatchObject({ kind: 'reserved', generation: 1 });
      const other = slot(actor._id, otherPage, 1);
      expect(await reservePageLinkClaimSlot(crowi, other)).toMatchObject({ kind: 'reserved', generation: 2 });
      // The actor holds a Role, and another writer moves it first (a third reservation): the barrier is stale, and the
      // retry on the fresh state keeps the Role and every other reservation.
      const role = newId();
      await states().updateOne({ userId: actor._id }, { $set: { roleIds: [role] } });
      const third = slot(actor._id, newId(), 2);
      expect(await reservePageLinkClaimSlot(crowi, third)).toMatchObject({ kind: 'reserved', generation: 3 });
      expect(await compareAndSetClaims(crowi, { userId: actor._id, expectedGeneration: 2, next: [], removePageId: page })).toMatchObject({
        kind: 'stale',
        generation: 3,
      });
      const fresh3 = await readUserAuthorizationState(crowi, actor._id);
      expect(
        await compareAndSetClaims(crowi, { userId: actor._id, expectedGeneration: fresh3.generation, next: fresh3.claims, removePageId: page }),
      ).toMatchObject({
        kind: 'accepted',
        accepted: { generation: 4 },
      });
      expect((await readPageLinkClaimSlotPrimary(crowi, { userId: actor._id, pageId: page })).reservation).toBeNull();
      for (const kept of [otherPage, third.pageId])
        expect((await readPageLinkClaimSlotPrimary(crowi, { userId: actor._id, pageId: kept })).reservation).not.toBeNull();
      expect((await readUserAuthorizationState(crowi, actor._id)).roleIds.map(String)).toEqual([String(role)]);

      // A lost answer: a row one generation on with the same claims but the Page's reservation still there is someone else's write.
      const lost = await makeUser(crowi);
      expect(await reservePageLinkClaimSlot(crowi, slot(lost._id, page, 0))).toMatchObject({ kind: 'reserved', generation: 1 });
      jest.spyOn(mongoose.model('UserAuthorizationState'), 'updateOne').mockImplementationOnce((async () => {
        // Another write advanced the generation and kept the reservation; this barrier's own write never landed.
        await states().updateOne({ userId: lost._id }, { $set: { generation: 2 } });
        return { matchedCount: 0, modifiedCount: 0 };
      }) as never);
      expect(await compareAndSetClaims(crowi, { userId: lost._id, expectedGeneration: 1, next: [], removePageId: page })).toMatchObject({ kind: 'stale' });
      jest.restoreAllMocks();
      // Resumed with no progress recorded: a new barrier on the current generation establishes it.
      expect(await compareAndSetClaims(crowi, { userId: lost._id, expectedGeneration: 2, next: [], removePageId: page })).toMatchObject({
        kind: 'accepted',
        accepted: { generation: 3 },
      });
      expect((await readPageLinkClaimSlotPrimary(crowi, { userId: lost._id, pageId: page })).reservation).toBeNull();
    });
  });

  describe('D-4c: 511 claimsから異なる2 Pageの予約競合で片方だけ取得、512 claims拒否、予約→昇格で枠数不変、既存claims writerの枠横取り拒否、予約を認可/relationへ混ぜない、同じPage予約の共用・他Page予約保持', () => {
    test('counts reservations and claims together against the cap, promotes without a new slot, and keeps reservations out of the claims and relations', async () => {
      const { compareAndSetClaims, MAX_CLAIMS_PER_USER, promotePageLinkClaimSlot, readUserAuthorizationState, reservePageLinkClaimSlot } = stateModule;
      const actor = await makeUser(crowi);
      const held = Array.from({ length: MAX_CLAIMS_PER_USER - 1 }, () => ({ pageId: newId() }));
      await states().insertOne({
        userId: actor._id,
        generation: 1,
        roleIds: [],
        claims: held,
        claimReservations: [],
        roleIdsReceipt: null,
        createdAt: new Date(),
      });
      // Two Pages race for the last slot: only one reservation is taken.
      const [a, b] = [newId(), newId()];
      const results = await Promise.all([reservePageLinkClaimSlot(crowi, slot(actor._id, a, 1)), reservePageLinkClaimSlot(crowi, slot(actor._id, b, 1))]);
      const won = results.filter((result) => result.kind === 'reserved');
      expect(won).toHaveLength(1);
      const winner = results[0].kind === 'reserved' ? a : b;
      const loser = winner === a ? b : a;
      // The loser, re-reading, now finds the cap.
      const state = await readUserAuthorizationState(crowi, actor._id);
      expect(await reservePageLinkClaimSlot(crowi, slot(actor._id, loser, state.generation))).toEqual({ kind: 'cap' });
      // An ordinary claims write cannot take the reserved slot.
      expect(
        await compareAndSetClaims(crowi, { userId: actor._id, expectedGeneration: state.generation, next: [...state.claims, { pageId: loser }] }),
      ).toMatchObject({
        kind: 'rejected',
        reason: 'claim-limit-exceeded',
      });
      // The reservation grants nothing: it is neither a claim nor a relation.
      expect(state.claims.map((claim) => String(claim.pageId))).not.toContain(String(winner));
      expect(await claims().countDocuments({ userId: actor._id, pageId: winner })).toBe(0);
      // A second reservation for the same Page and epoch shares the first; promotion keeps the slot count.
      const row = await states().findOne({ userId: actor._id });
      const reservation = (row?.claimReservations as { pageId: Types.ObjectId; reservationId: Types.ObjectId; sourceGeneration: number }[]).find((entry) =>
        entry.pageId.equals(winner),
      );
      expect(await reservePageLinkClaimSlot(crowi, { ...slot(actor._id, winner, state.generation), reservationId: newId() })).toMatchObject({
        kind: 'reserved',
        reservationId: reservation?.reservationId,
      });
      const promoted = await promotePageLinkClaimSlot(crowi, {
        userId: actor._id,
        pageId: winner,
        reservationId: reservation?.reservationId as Types.ObjectId,
        sourceGeneration: 1,
        expectedGeneration: state.generation,
      });
      expect(promoted.kind).toBe('accepted');
      const promotedState = await readUserAuthorizationState(crowi, actor._id);
      expect(promotedState.claims).toHaveLength(MAX_CLAIMS_PER_USER);
      // A full actor: 512 claims refuse any new reservation.
      expect(await reservePageLinkClaimSlot(crowi, slot(actor._id, newId(), promotedState.generation))).toEqual({ kind: 'cap' });

      // Another Page's reservation is kept across a promotion.
      const pair = await makeUser(crowi);
      const [p1, p2] = [newId(), newId()];
      const r1 = slot(pair._id, p1, 0);
      expect(await reservePageLinkClaimSlot(crowi, r1)).toMatchObject({ kind: 'reserved' });
      const r2 = slot(pair._id, p2, 1);
      expect(await reservePageLinkClaimSlot(crowi, r2)).toMatchObject({ kind: 'reserved' });
      expect((await promotePageLinkClaimSlot(crowi, { ...r1, expectedGeneration: 2 })).kind).toBe('accepted');
      const pairRow = await states().findOne({ userId: pair._id });
      expect((pairRow?.claimReservations as { pageId: Types.ObjectId }[]).map((entry) => String(entry.pageId))).toEqual([String(p2)]);
    });
  });
});

describe('readRoleMembersByRoleIdsPrimary', () => {
  const [dev, ops, other] = [newId(), newId(), newId()];
  const devOnly = Array.from({ length: 501 }, () => newId());
  const both = newId();

  beforeAll(async () => {
    await stateModule.ensureUserAuthorizationStateIndexes(crowi);
    await states().insertMany(
      [
        ...devOnly.map((userId) => ({ userId, generation: 1, roleIds: [dev, other] })),
        { userId: both, generation: 1, roleIds: [ops, dev] },
        { userId: newId(), generation: 1, roleIds: [other] },
      ].map((row) => ({ ...row, claims: [], createdAt: new Date() })),
    );
  });

  afterAll(async () => {
    await states().deleteMany({ roleIds: { $in: [dev, ops, other] } });
  });

  const read = () => stateModule.readRoleMembersByRoleIdsPrimary(crowi, [dev, ops]);

  it('returns only the wanted pairs from the settled Role sets, without any RoleMembership row', async () => {
    await states().updateOne({ userId: devOnly[0] }, { $set: { claims: [] } });
    const rows = await read();
    const of = (roleId: Types.ObjectId) => rows.filter((row) => row.roleId.equals(roleId)).map((row) => hexOf(row.userId));
    expect(of(dev).sort()).toEqual([...devOnly, both].map(hexOf).sort());
    expect(of(ops)).toEqual([hexOf(both)]);
    expect(rows).toHaveLength(503);
    expect(await memberships().countDocuments({ roleId: { $in: [dev, ops] } })).toBe(0);
  });

  it('reads once from the primary with a projection and a time limit, and nothing for no ids', async () => {
    const capture = captureQueries();
    try {
      await read();
      expect(await stateModule.readRoleMembersByRoleIdsPrimary(crowi, [])).toEqual([]);
    } finally {
      capture.restore();
    }
    expect(capture.records).toHaveLength(1);
    expect(readPreferenceMode(capture.records[0])).toBe('primary');
    expect(capture.records[0].options.maxTimeMS).toBe(2000);
    expect(capture.records[0].fields).toEqual({ _id: 0, userId: 1, roleIds: 1 });
    expect(capture.records[0].filter).toEqual({ roleIds: { $in: [dev, ops] } });
  });

  it.each([
    ['a driver failure', newDriverFailure()],
    ['an expired time limit', new mongoose.mongo.MongoServerError({ message: 'operation exceeded time limit 0123456789abcdef', code: 50 })],
  ])('sanitizes %s', async (_label, injected) => {
    const failing = failQueriesOf('UserAuthorizationState', injected);
    try {
      expectRedactedOperationalError(await read().catch((err: unknown) => err), injected);
    } finally {
      failing.restore();
    }
  });
});
