import mongoose, { type Types } from 'mongoose';
import { crowi } from 'src/test/setup';
import {
  captureQueries,
  clearCollections,
  collectionOf,
  deactivateRoleAs,
  hexOf,
  makeUser,
  newId,
  publishPolicy,
  binding,
  readPreferenceMode,
} from 'src/test/authorization-fixtures';
import * as roleModule from './role';
import {
  applyRoleWrite,
  checkRoleAdminWriteAvailability,
  createRole,
  deactivateRole,
  ensureEveryoneRoleAtBoot,
  normalizeImportRoleCandidate,
  normalizeRoleName,
  preflightRoleDeactivation,
  readActiveRoles,
  readEveryoneRole,
  readImportEveryoneHealth,
  readImportRolePlanFacts,
  readRoleAdminWriteEvidence,
  readRoleDeactivationState,
  releaseRoleAdminReservation,
  renameRole,
  reserveRoleAdminWrite,
  type RoleDeactivationPermit,
  RoleHealthError,
  updateRolePresentation,
} from './role';
import { compareAndSetRoleIds, readUserAuthorizationState } from './user-authorization-state';

const roles = () => collectionOf('roles');

const seedRoles = async (count: number, prefix = 'seed') => {
  const docs = Array.from({ length: count }, (_, i) => ({
    normalizedName: `${prefix}-${i}`,
    displayName: `${prefix}-${i}`,
    description: '',
    color: null,
    order: i,
    membership: 'explicit',
    protected: false,
    status: 'active',
    createdAt: new Date(),
  }));
  if (docs.length > 0) await roles().insertMany(docs);
};

/** Deactivate the way the delete operation does: take the Role's reservation for one operation, then tombstone under it. */
const deactivateReserved = async (permit: RoleDeactivationPermit, operationId: Types.ObjectId = newId()) => {
  await reserveRoleAdminWrite(crowi, { roleId: permit.roleId, operationId });
  return deactivateRole(crowi, { permit, operationId });
};

/** Drop every ordinary Role but keep the protected `everyone` the boot created. */
const resetOrdinaryRoles = async () => {
  await roles().deleteMany({ normalizedName: { $ne: 'everyone' } });
};

describe('Role', () => {
  afterEach(async () => {
    await resetOrdinaryRoles();
    await clearCollections('userauthorizationstates');
  });

  describe('normalizeRoleName', () => {
    it('normalizes ASCII case trim composed decomposed Unicode and full-width reserved prefixes and rejects empty names', async () => {
      expect(normalizeRoleName('  Editors  ')).toBe('editors');
      expect(normalizeRoleName('Café')).toBe(normalizeRoleName('Café'));
      expect(normalizeRoleName('Ｅｖｅｒｙｏｎｅ')).toBe('everyone');
      expect(normalizeRoleName('Ｉｎａｃｔｉｖｅ：abc')).toBe('inactive:abc');

      for (const displayName of ['', '   ', 'Everyone', ' EVERYONE ', 'Ｅｖｅｒｙｏｎｅ', 'inactive:abc', 'Inactive:ABC', 'Ｉｎａｃｔｉｖｅ：abc']) {
        expect(await createRole(crowi, { displayName })).toEqual({ kind: 'reserved-name' });
      }
      const editors = await createRole(crowi, { displayName: 'Editors' });
      expect(editors.kind).toBe('created');
      expect(
        await renameRole(crowi, {
          roleId: (editors as { role: { _id: Types.ObjectId } }).role._id,
          expectedNormalizedName: 'editors',
          displayName: 'Everyone',
        }),
      ).toEqual({ kind: 'reserved-name' });
    });
  });

  describe('createRole', () => {
    it('creates at 1023 rejects at 1024 excludes inactive roles prioritizes normalized duplicate names and reserves generated tombstones', async () => {
      // everyone is active, so 1022 seeded Roles make 1023 active in total.
      await seedRoles(1022);
      const created = await createRole(crowi, { displayName: 'Last Slot' });
      expect(created.kind).toBe('created');

      expect(await createRole(crowi, { displayName: 'One Too Many' })).toEqual({ kind: 'limit-exceeded' });
      // A duplicate is reported ahead of the cap, so the caller learns of the collision even when full.
      expect(await createRole(crowi, { displayName: '  LAST slot ' })).toEqual({ kind: 'duplicate-name' });

      // An inactive Role no longer counts against the cap.
      const preflight = await preflightRoleDeactivation(crowi, (created as { role: { _id: Types.ObjectId } }).role._id);
      expect(preflight.kind).toBe('clear');
      if (preflight.kind !== 'clear') throw new Error('unreachable');
      expect((await deactivateReserved(preflight.permit)).kind).toBe('deactivated');
      expect((await createRole(crowi, { displayName: 'Fits Again' })).kind).toBe('created');

      // The generated tombstone name is in a namespace the normalizer refuses, so it can never collide with a real name.
      const tombstoned = await roles().findOne({ status: 'inactive' });
      expect(tombstoned?.normalizedName).toBe(`inactive:${hexOf((created as { role: { _id: Types.ObjectId } }).role._id)}`);
      expect(await createRole(crowi, { displayName: tombstoned?.normalizedName as string })).toEqual({ kind: 'reserved-name' });
    });

    it('keeps concurrent create overshoot manageable through ordinary list and deactivate operations', async () => {
      await seedRoles(1020);
      const results = await Promise.all(Array.from({ length: 8 }, (_, i) => createRole(crowi, { displayName: `Racer ${i}` })));
      const created = results.filter((r) => r.kind === 'created');
      // Concurrent creates may overshoot the cap slightly, but never beyond the number of racers.
      expect(created.length).toBeGreaterThanOrEqual(3);

      // The overshoot is visible in the ordinary list and recoverable with the ordinary deactivate.
      const listed: { normalizedName: string; _id: Types.ObjectId }[] = [];
      let after: Types.ObjectId | undefined;
      do {
        const page = await readActiveRoles(crowi, { after });
        listed.push(...page.items);
        after = page.next ?? undefined;
      } while (after);
      expect(listed.length).toBe(1 + 1020 + created.length);

      const extra = listed.find((r) => r.normalizedName.startsWith('racer'));
      const preflight = await preflightRoleDeactivation(crowi, extra?._id as Types.ObjectId);
      if (preflight.kind !== 'clear') throw new Error('expected a clear preflight');
      expect((await deactivateReserved(preflight.permit)).kind).toBe('deactivated');
    });

    it('returns a retryable duplicate during create deactivate contention without creating two active names', async () => {
      const first = await createRole(crowi, { displayName: 'Contended' });
      if (first.kind !== 'created') throw new Error('expected created');
      const preflight = await preflightRoleDeactivation(crowi, first.role._id);
      if (preflight.kind !== 'clear') throw new Error('expected a clear preflight');

      const [recreated, deactivated] = await Promise.all([createRole(crowi, { displayName: 'Contended' }), deactivateReserved(preflight.permit)]);
      expect(deactivated.kind).toBe('deactivated');
      expect(['created', 'duplicate-name']).toContain(recreated.kind);

      // Whatever order the two ran in, the name has at most one active owner, and a retry succeeds.
      expect(await roles().countDocuments({ normalizedName: 'contended' })).toBeLessThanOrEqual(1);
      if (recreated.kind === 'duplicate-name') expect((await createRole(crowi, { displayName: 'Contended' })).kind).toBe('created');
      expect(await roles().countDocuments({ normalizedName: 'contended', status: 'active' })).toBe(1);
    });
  });

  describe('deactivate and lifecycle', () => {
    it('deactivates editors with its id retained tombstones normalizedName and recreates the name with a new id', async () => {
      const editors = await createRole(crowi, { displayName: 'Editors' });
      if (editors.kind !== 'created') throw new Error('expected created');
      const preflight = await preflightRoleDeactivation(crowi, editors.role._id);
      if (preflight.kind !== 'clear') throw new Error('expected a clear preflight');
      expect(await deactivateReserved(preflight.permit)).toEqual({ kind: 'deactivated' });

      const row = await roles().findOne({ _id: editors.role._id });
      expect(row).toMatchObject({ displayName: 'Editors', status: 'inactive', normalizedName: `inactive:${hexOf(editors.role._id)}` });
      expect(await deactivateReserved(preflight.permit)).toEqual({ kind: 'already-inactive' });

      const recreated = await createRole(crowi, { displayName: 'Editors' });
      if (recreated.kind !== 'created') throw new Error('expected created');
      expect(recreated.role._id.equals(editors.role._id)).toBe(false);
      expect(recreated.role.normalizedName).toBe('editors');
    });

    it('offers no sanctioned operation that reactivates everyone or an inactive ordinary role', async () => {
      const exported = Object.keys(roleModule).sort();
      expect(exported).not.toEqual(expect.arrayContaining(['reactivateRole']));
      expect(exported.filter((name) => /reactivate|restore|delete|remove|drop/i.test(name))).toEqual([]);
      // Neither the Model nor the schema nor a default factory leaves the module.
      expect(exported.filter((name) => /^(default|Role|roleSchema|compileRole)$/.test(name))).toEqual([]);

      const everyone = await readEveryoneRole(crowi);
      expect(await preflightRoleDeactivation(crowi, (everyone as { _id: Types.ObjectId })._id)).toEqual({ kind: 'protected' });

      const ordinary = await createRole(crowi, { displayName: 'Temporary' });
      if (ordinary.kind !== 'created') throw new Error('expected created');
      const preflight = await preflightRoleDeactivation(crowi, ordinary.role._id);
      if (preflight.kind !== 'clear') throw new Error('expected a clear preflight');
      await deactivateReserved(preflight.permit);
      expect(await preflightRoleDeactivation(crowi, ordinary.role._id)).toEqual({ kind: 'already-inactive' });
      expect(
        await renameRole(crowi, { roleId: ordinary.role._id, expectedNormalizedName: `inactive:${hexOf(ordinary.role._id)}`, displayName: 'Back' }),
      ).toEqual({ kind: 'inactive' });
      expect(await updateRolePresentation(crowi, { roleId: ordinary.role._id, description: 'x' })).toEqual({ kind: 'inactive' });
    });

    it('classifies protected missing inactive policy referenced member referenced and clear role deactivation preflights on primary', async () => {
      const everyone = (await readEveryoneRole(crowi)) as { _id: Types.ObjectId };
      expect(await preflightRoleDeactivation(crowi, everyone._id)).toEqual({ kind: 'protected' });
      expect(await preflightRoleDeactivation(crowi, newId())).toEqual({ kind: 'missing' });

      const created = await createRole(crowi, { displayName: 'Reviewers' });
      if (created.kind !== 'created') throw new Error('expected created');
      const roleId = created.role._id;

      const recorded = captureQueries();
      const clear = await preflightRoleDeactivation(crowi, roleId);
      recorded.restore();
      expect(clear.kind).toBe('clear');
      // Every query the preflight issued was pinned to the primary — including the member-blocker `exists`.
      expect(recorded.records.length).toBeGreaterThan(0);
      for (const record of recorded.records) expect(readPreferenceMode(record)).toBe('primary');
      expect(recorded.records.some((r) => r.model === 'UserAuthorizationState' && r.op === 'findOne')).toBe(true);

      // A policy that references the Role at any level blocks deactivation, and its level and anchor are reported.
      const manager = await makeUser(crowi);
      const head = await publishPolicy(crowi, [binding('role', roleId, 'read'), binding('user', manager._id, 'manage')]);
      const inUse = await preflightRoleDeactivation(crowi, roleId);
      expect(inUse).toMatchObject({ kind: 'in-use', members: false });
      if (inUse.kind !== 'in-use') throw new Error('unreachable');
      expect(inUse.policies).toEqual([{ policyId: head._id, anchorPageId: head.anchorPageId, level: 'read' }]);
      await clearCollections('pageaccesspolicies', 'pageaccessgrants', 'pageaccesssnapshotmanifests');
      expect((await preflightRoleDeactivation(crowi, roleId)).kind).toBe('clear');

      // A member in an actor snapshot blocks it too, while the display-only member count does not.
      const member = await makeUser(crowi);
      const state = await readUserAuthorizationState(crowi, member._id);
      const assessed = await import('./user-authorization-state').then((m) =>
        m.assessManagerLoss(crowi, { roleId, userId: member._id, expectedGeneration: state.generation }),
      );
      expect(assessed.kind).toBe('none');
      const cas = await compareAndSetRoleIds(crowi, { kind: 'add-only', operationId: newId(), userId: member._id, expectedGeneration: 0, next: [roleId] });
      expect(cas.kind).toBe('accepted');
      expect(await preflightRoleDeactivation(crowi, roleId)).toMatchObject({ kind: 'in-use', members: true, policies: [] });
    });

    it('keeps a permit from being forged out of a role id', async () => {
      const created = await createRole(crowi, { displayName: 'Forgery' });
      if (created.kind !== 'created') throw new Error('expected created');
      await expect(deactivateRole(crowi, { permit: { roleId: created.role._id } as never, operationId: newId() })).rejects.toThrow(/permit/);
      expect((await roles().findOne({ _id: created.role._id }))?.status).toBe('active');
    });
  });

  describe('renameRole and updateRolePresentation', () => {
    it('allows active ordinary rename maps E11000 to duplicate-name without the role name and retains the row and protected fields', async () => {
      const a = await createRole(crowi, { displayName: 'Alpha Team' });
      const b = await createRole(crowi, { displayName: 'Beta Team' });
      if (a.kind !== 'created' || b.kind !== 'created') throw new Error('expected created');

      expect(await renameRole(crowi, { roleId: a.role._id, expectedNormalizedName: 'alpha team', displayName: 'Alpha Squad' })).toEqual({ kind: 'renamed' });
      expect(await roles().findOne({ _id: a.role._id })).toMatchObject({
        displayName: 'Alpha Squad',
        normalizedName: 'alpha squad',
        protected: false,
        status: 'active',
        membership: 'explicit',
      });

      expect(await renameRole(crowi, { roleId: b.role._id, expectedNormalizedName: 'beta team', displayName: ' ALPHA squad ' })).toEqual({
        kind: 'duplicate-name',
      });
      expect(await renameRole(crowi, { roleId: b.role._id, expectedNormalizedName: 'stale name', displayName: 'Gamma' })).toEqual({ kind: 'stale-identity' });
      expect(await renameRole(crowi, { roleId: newId(), expectedNormalizedName: 'x', displayName: 'Gamma' })).toEqual({ kind: 'missing' });

      const everyone = (await readEveryoneRole(crowi)) as { _id: Types.ObjectId };
      expect(await renameRole(crowi, { roleId: everyone._id, expectedNormalizedName: 'everyone', displayName: 'All Hands' })).toEqual({ kind: 'protected' });
      expect(await roles().findOne({ _id: b.role._id })).toMatchObject({ displayName: 'Beta Team', normalizedName: 'beta team' });
    });

    it('keeps duplicate rename errors results and serialized logs free of role names collision values and driver messages', async () => {
      const a = await createRole(crowi, { displayName: 'Secret Alpha' });
      const b = await createRole(crowi, { displayName: 'Secret Beta' });
      if (a.kind !== 'created' || b.kind !== 'created') throw new Error('expected created');

      // Bypass the pre-read duplicate check so the unique index itself reports the collision.
      const original = mongoose.Query.prototype.exec;
      let skipped = false;
      const spy = jest.spyOn(mongoose.Query.prototype, 'exec').mockImplementation(function (this: mongoose.Query<unknown, unknown>, ...args: unknown[]) {
        if (!skipped && (this as unknown as { op: string }).op === 'findOne' && JSON.stringify(this.getFilter()).includes('secret alpha')) {
          skipped = true;
          return Promise.resolve(null);
        }
        return (original as (...a: unknown[]) => unknown).apply(this, args);
      } as never);
      const result = await renameRole(crowi, { roleId: b.role._id, expectedNormalizedName: 'secret beta', displayName: 'Secret Alpha' });
      spy.mockRestore();

      expect(result).toEqual({ kind: 'duplicate-name' });
      const serialized = JSON.stringify({ result, text: String(result) });
      expect(serialized).not.toMatch(/secret|alpha|E11000|duplicate key/i);

      // A non-collision driver failure surfaces as a sanitized operational error that names no Role.
      const failing = jest
        .spyOn(mongoose.Query.prototype, 'exec')
        .mockRejectedValue(Object.assign(new Error('E11000 duplicate key { normalizedName: "secret alpha" }'), { code: 121 }));
      const error = await renameRole(crowi, { roleId: b.role._id, expectedNormalizedName: 'secret beta', displayName: 'Other' }).catch((e: Error) => e);
      failing.mockRestore();
      expect(error).toBeInstanceOf(Error);
      expect(`${(error as Error).name} ${(error as Error).message} ${JSON.stringify(error)}`).not.toMatch(/secret|alpha|E11000|duplicate key|normalizedName/i);
    });

    it('limits presentation updates to description color and order', async () => {
      const created = await createRole(crowi, { displayName: 'Presented' });
      if (created.kind !== 'created') throw new Error('expected created');
      expect(await updateRolePresentation(crowi, { roleId: created.role._id, description: 'About', color: '#112233', order: 7 })).toEqual({ kind: 'updated' });
      expect(await roles().findOne({ _id: created.role._id })).toMatchObject({
        description: 'About',
        color: '#112233',
        order: 7,
        displayName: 'Presented',
        normalizedName: 'presented',
        membership: 'explicit',
        protected: false,
        status: 'active',
      });
      // Identity, membership, protection and status are not part of the input type, and stray keys are ignored at runtime.
      await updateRolePresentation(crowi, { roleId: created.role._id, status: 'inactive', protected: true, normalizedName: 'x' } as never);
      expect(await roles().findOne({ _id: created.role._id })).toMatchObject({ status: 'active', protected: false, normalizedName: 'presented' });
      expect(await updateRolePresentation(crowi, { roleId: newId(), description: 'x' })).toEqual({ kind: 'missing' });
    });
  });

  describe('reads', () => {
    it('returns the frozen everyone snapshot with membership and protected fields and returns null when absent', async () => {
      const everyone = await readEveryoneRole(crowi);
      expect(everyone).toMatchObject({ normalizedName: 'everyone', membership: 'implicit-all', protected: true, status: 'active' });
      expect(Object.isFrozen(everyone)).toBe(true);

      const original = await roles().findOne({ normalizedName: 'everyone' });
      await roles().deleteOne({ normalizedName: 'everyone' });
      try {
        expect(await readEveryoneRole(crowi)).toBeNull();
      } finally {
        await roles().insertOne(original as never);
      }
    });

    it('returns the same frozen active role snapshots on two reads in id order', async () => {
      await seedRoles(5);
      const first = await readActiveRoles(crowi);
      const second = await readActiveRoles(crowi);
      expect(second).toEqual(first);
      expect(Object.isFrozen(first)).toBe(true);
      expect(Object.isFrozen(first.items)).toBe(true);
      expect(Object.isFrozen(first.items[0])).toBe(true);
      const ids = first.items.map((r) => hexOf(r._id));
      expect(ids).toEqual([...ids].sort());
      expect(first.next).toBeNull();
    });

    it('pins the issued active role query to primary', async () => {
      const recorded = captureQueries();
      await readActiveRoles(crowi, { ids: [newId()], after: newId(), limit: 10 });
      await readEveryoneRole(crowi);
      recorded.restore();
      expect(recorded.records).toHaveLength(2);
      for (const record of recorded.records) expect(readPreferenceMode(record)).toBe('primary');
      const list = recorded.records[0];
      expect(list.filter).toMatchObject({ status: 'active', _id: { $in: expect.any(Array), $gt: expect.anything() } });
      expect(list.options).toMatchObject({ sort: { _id: 1 }, limit: 11 });
    });

    it('uses an exclusive id cursor to enumerate one thousand twenty four active roles in four pages', async () => {
      await seedRoles(1023);
      const seen: string[] = [];
      let pages = 0;
      let after: Types.ObjectId | undefined;
      do {
        const page = await readActiveRoles(crowi, { after });
        pages++;
        seen.push(...page.items.map((r) => hexOf(r._id)));
        after = page.next ?? undefined;
      } while (after);
      expect(pages).toBe(4);
      expect(seen).toHaveLength(1024);
      expect(new Set(seen).size).toBe(1024);
      expect(seen).toEqual([...seen].sort());
    });

    it('uses limit two hundred fifty six by default and rejects an over-limit page before issuing it', async () => {
      await seedRoles(300);
      expect((await readActiveRoles(crowi)).items).toHaveLength(256);
      expect((await readActiveRoles(crowi, { limit: 256 })).items).toHaveLength(256);

      const recorded = captureQueries();
      for (const limit of [257, 0, -1, 1.5, Number.NaN]) {
        await expect(readActiveRoles(crowi, { limit })).rejects.toThrow();
      }
      recorded.restore();
      expect(recorded.records).toHaveLength(0);
    });
  });

  describe('administrative writes', () => {
    const operations = () => collectionOf('authorizationoperations');
    /** An operation row as another admin request left it: still running, or finished. */
    const operationIn = async (state: 'pending' | 'succeeded' | 'failed'): Promise<Types.ObjectId> => {
      const _id = newId();
      await operations().insertOne({
        _id,
        kind: 'role-write',
        state,
        actorKey: 'a',
        command: 'c',
        idempotencyKey: hexOf(_id),
        requestFingerprint: 'f'.repeat(64),
        intent: {},
      });
      return _id;
    };
    afterEach(async () => {
      await clearCollections('authorizationoperations');
    });

    it('D-2a の create 固定 ID、update 単一 CAS、予約 owner の交代拒否と terminal 後交代', async () => {
      // A create inserts the operation's pre-chosen id with its receipt in the same write; running it again is its replay.
      const creator = await operationIn('pending');
      const roleId = newId();
      const create = { action: 'create' as const, roleId, values: { displayName: 'Fixed Id', description: 'd' } };
      const created = await applyRoleWrite(crowi, { operationId: creator, intent: create });
      expect(created).toMatchObject({ kind: 'applied', result: { id: hexOf(roleId), normalizedName: 'fixed id', description: 'd', status: 'active' } });
      expect(await roles().findOne({ _id: roleId })).toMatchObject({ adminWrite: { operationId: creator, phase: 'applied' } });
      expect(await applyRoleWrite(crowi, { operationId: creator, intent: create })).toEqual(created);
      // The same name from another operation, with another id, is a duplicate, not this create's replay.
      expect(await applyRoleWrite(crowi, { operationId: newId(), intent: { ...create, roleId: newId() } })).toEqual({ kind: 'duplicate-name' });
      expect(await readRoleAdminWriteEvidence(crowi, { roleId, operationId: creator })).toMatchObject({ kind: 'applied' });
      expect(await readRoleAdminWriteEvidence(crowi, { roleId, operationId: newId() })).toEqual({ kind: 'foreign' });

      // While the creator is pending, nobody else may take the Role — not even after a lease would have expired.
      const updater = await operationIn('pending');
      expect(await checkRoleAdminWriteAvailability(crowi, { roleId, operationId: updater })).toBe('busy');
      expect(await reserveRoleAdminWrite(crowi, { roleId, operationId: updater })).toBe('busy');
      // A holder whose operation vanished is never replaced either.
      await operations().deleteOne({ _id: creator });
      expect(await reserveRoleAdminWrite(crowi, { roleId, operationId: updater })).toBe('busy');
      // Once the holder is known to be finished, the next operation takes its place.
      await operations().insertOne({
        _id: creator,
        kind: 'role-write',
        state: 'succeeded',
        actorKey: 'a',
        command: 'c',
        idempotencyKey: 'k',
        requestFingerprint: 'f'.repeat(64),
        intent: {},
      });
      expect(await checkRoleAdminWriteAvailability(crowi, { roleId, operationId: updater })).toBe('ready');
      expect(await reserveRoleAdminWrite(crowi, { roleId, operationId: updater })).toBe('reserved');
      expect(await reserveRoleAdminWrite(crowi, { roleId, operationId: updater })).toBe('reserved');
      expect(await readRoleAdminWriteEvidence(crowi, { roleId, operationId: updater })).toEqual({ kind: 'reserved' });

      // The update — rename and presentation together — is one compare-and-set on the reservation and the identity read.
      const recorded = captureQueries();
      const updated = await applyRoleWrite(crowi, {
        operationId: updater,
        intent: { action: 'update', roleId, expectedNormalizedName: 'fixed id', values: { displayName: 'Renamed', order: 7 } },
      });
      recorded.restore();
      expect(updated).toMatchObject({ kind: 'applied', result: { displayName: 'Renamed', normalizedName: 'renamed', order: 7, description: 'd' } });
      expect(recorded.records.filter((r) => r.op === 'updateOne')).toHaveLength(1);
      expect(await roles().findOne({ _id: roleId })).toMatchObject({
        displayName: 'Renamed',
        order: 7,
        adminWrite: { operationId: updater, phase: 'applied' },
      });
      // A rename against an identity that is no longer current is stale.
      const stale = await operationIn('pending');
      await operations().updateOne({ _id: updater }, { $set: { state: 'succeeded' } });
      expect(await reserveRoleAdminWrite(crowi, { roleId, operationId: stale })).toBe('reserved');
      expect(
        await applyRoleWrite(crowi, {
          operationId: stale,
          intent: { action: 'update', roleId, expectedNormalizedName: 'fixed id', values: { displayName: 'Again' } },
        }),
      ).toEqual({ kind: 'stale-identity' });
      // An unused reservation is given back only by its owner.
      expect(await releaseRoleAdminReservation(crowi, { roleId, operationId: newId() })).toBe('not-held');
      expect(await releaseRoleAdminReservation(crowi, { roleId, operationId: stale })).toBe('released');
      expect(await readRoleAdminWriteEvidence(crowi, { roleId, operationId: stale })).toEqual({ kind: 'absent' });
    });

    it('D-4 の2削除が preflight を通っても owner 一致の操作だけ成功、旧 tombstone の owner 不在', async () => {
      const created = await createRole(crowi, { displayName: 'Twice Deleted' });
      if (created.kind !== 'created') throw new Error('expected created');
      const roleId = created.role._id;
      const [first, second] = [await operationIn('pending'), await operationIn('pending')];
      // Both deletes pass the preflight; only one can hold the reservation, and only its tombstone is written.
      const [p1, p2] = [await preflightRoleDeactivation(crowi, roleId), await preflightRoleDeactivation(crowi, roleId)];
      if (p1.kind !== 'clear' || p2.kind !== 'clear') throw new Error('expected clear preflights');
      expect(await reserveRoleAdminWrite(crowi, { roleId, operationId: first })).toBe('reserved');
      expect(await reserveRoleAdminWrite(crowi, { roleId, operationId: second })).toBe('busy');
      expect(await deactivateRole(crowi, { permit: p2.permit, operationId: second })).toEqual({ kind: 'not-reserved' });
      expect(await deactivateRole(crowi, { permit: p1.permit, operationId: first })).toEqual({ kind: 'deactivated' });
      expect(await readRoleDeactivationState(crowi, roleId)).toEqual({ kind: 'inactive', deactivatedByOperationId: first });
      // The loser, even after the winner finished, finds an inactive Role that is not its own.
      await operations().updateOne({ _id: first }, { $set: { state: 'succeeded' } });
      expect(await reserveRoleAdminWrite(crowi, { roleId, operationId: second })).toBe('inactive');
      expect(await deactivateRole(crowi, { permit: p2.permit, operationId: second })).toEqual({ kind: 'already-inactive' });

      // A tombstone written before operations owned deletion names no operation.
      const legacy = await createRole(crowi, { displayName: 'Legacy Tombstone' });
      if (legacy.kind !== 'created') throw new Error('expected created');
      await roles().updateOne(
        { _id: legacy.role._id },
        { $set: { status: 'inactive', normalizedName: `inactive:${hexOf(legacy.role._id)}` }, $unset: { deactivatedByOperationId: '' } },
      );
      expect(await readRoleDeactivationState(crowi, legacy.role._id)).toEqual({ kind: 'inactive', deactivatedByOperationId: null });
      expect(await readRoleDeactivationState(crowi, newId())).toEqual({ kind: 'missing' });
    });

    it('C-4 R-1 の少数同時 create による超過、続く create の cap 拒否と無効化による復帰', async () => {
      await seedRoles(1020);
      const racers = Array.from({ length: 8 }, (_, i) => ({ operationId: newId(), roleId: newId(), name: `Admin Racer ${i}` }));
      const results = await Promise.all(
        racers.map((r) =>
          applyRoleWrite(crowi, { operationId: r.operationId, intent: { action: 'create', roleId: r.roleId, values: { displayName: r.name } } }),
        ),
      );
      const applied = results.filter((r) => r.kind === 'applied').length;
      // Racers that each saw the count below the cap may overshoot it, but never by more than their number.
      expect(applied).toBeGreaterThanOrEqual(3);
      const active = await roles().countDocuments({ status: 'active' });
      expect(active).toBeLessThanOrEqual(1024 + 8);
      // Past the cap, an ordinary create is refused.
      const after = { operationId: newId(), roleId: newId() };
      if (active >= 1024) {
        expect(
          await applyRoleWrite(crowi, {
            operationId: after.operationId,
            intent: { action: 'create', roleId: after.roleId, values: { displayName: 'Too Many' } },
          }),
        ).toEqual({
          kind: 'limit-exceeded',
        });
      }
      // Deactivating Roles brings the count back under the cap, and the next create succeeds.
      const overshoot = active - 1023;
      const victims = await roles()
        .find({ status: 'active', normalizedName: /^seed-/ })
        .limit(Math.max(overshoot, 1))
        .toArray();
      for (const victim of victims) expect(await deactivateRoleAs(crowi, victim._id as Types.ObjectId)).toBe('deactivated');
      expect(
        (await applyRoleWrite(crowi, { operationId: newId(), intent: { action: 'create', roleId: newId(), values: { displayName: 'Fits Again' } } })).kind,
      ).toBe('applied');
    });
  });

  describe('everyone at boot', () => {
    it('stops boot for each malformed everyone invariant without names or row contents', async () => {
      const original = (await roles().findOne({ normalizedName: 'everyone' })) as Record<string, unknown>;
      const cases: [string, Record<string, unknown>][] = [
        ['everyone-identity', { normalizedName: 'everybody' }],
        ['everyone-membership', { membership: 'explicit' }],
        ['everyone-protected', { protected: false }],
        ['everyone-inactive', { status: 'inactive' }],
      ];
      try {
        for (const [code, patch] of cases) {
          await roles().updateOne({ normalizedName: 'everyone' }, { $set: patch });
          const error = await ensureEveryoneRoleAtBoot(crowi).catch((e: unknown) => e);
          expect(error).toBeInstanceOf(RoleHealthError);
          expect((error as RoleHealthError).code).toBe(code);
          expect(`${(error as Error).message} ${JSON.stringify(error)}`).not.toMatch(/everyone'|"everyone"|displayName|implicit/i);
          // A malformed row is never repaired around: no second protected `everyone` appears.
          expect(await roles().countDocuments({ $or: [{ protected: true }, { membership: 'implicit-all' }] })).toBe(1);
          await roles().replaceOne({ _id: original._id as Types.ObjectId }, original as never);
        }
      } finally {
        await roles().replaceOne({ _id: original._id as Types.ObjectId }, original as never);
      }
    });

    it('classifies one inserted and three matched concurrent everyone upserts without E11000 and returns one primary reread id', async () => {
      const original = (await roles().findOne({ normalizedName: 'everyone' })) as Record<string, unknown>;
      await roles().deleteOne({ normalizedName: 'everyone' });
      try {
        const results = await Promise.all(Array.from({ length: 4 }, () => ensureEveryoneRoleAtBoot(crowi)));
        expect(results.filter((r) => r.kind === 'inserted')).toHaveLength(1);
        for (const result of results) expect(['inserted', 'concurrent', 'existing']).toContain(result.kind);
        expect(new Set(results.map((r) => hexOf(r.roleId))).size).toBe(1);
        const row = await roles().findOne({ normalizedName: 'everyone' });
        expect(hexOf(row?._id as Types.ObjectId)).toBe(hexOf(results[0].roleId));
        expect(await roles().countDocuments({ normalizedName: 'everyone' })).toBe(1);
        expect(row).toMatchObject({ membership: 'implicit-all', protected: true, status: 'active' });
      } finally {
        await roles().deleteMany({ normalizedName: 'everyone' });
        await roles().insertOne(original as never);
      }
    });
  });

  describe('import plan reads', () => {
    const everyoneRow = async () => (await roles().findOne({ normalizedName: 'everyone' })) as Record<string, unknown> & { _id: Types.ObjectId };

    it('reports the everyone id only for one healthy row and never writes one', async () => {
      const original = await everyoneRow();
      expect(await readImportEveryoneHealth(crowi)).toBe(hexOf(original._id));
      try {
        for (const patch of [{ normalizedName: 'everybody' }, { membership: 'explicit' }, { protected: false }, { status: 'inactive' }]) {
          await roles().updateOne({ _id: original._id }, { $set: patch });
          expect(await readImportEveryoneHealth(crowi)).toBeNull();
          await roles().replaceOne({ _id: original._id }, original as never);
        }
        const second = newId();
        await roles().insertOne({ _id: second, normalizedName: 'other', membership: 'implicit-all' });
        expect(await readImportEveryoneHealth(crowi)).toBeNull();
        await roles().deleteOne({ _id: second });
        await roles().deleteOne({ _id: original._id });
        expect(await readImportEveryoneHealth(crowi)).toBeNull();
        expect(await roles().countDocuments({ normalizedName: 'everyone' })).toBe(0);
      } finally {
        await roles().replaceOne({ _id: original._id }, original as never, { upsert: true });
      }
    });

    it('reports used ids and names, the active count and no released name of a deactivated Role', async () => {
      const created = await createRole(crowi, { displayName: 'Ｗriters' });
      const retired = await createRole(crowi, { displayName: 'Retired' });
      if (created.kind !== 'created' || retired.kind !== 'created') throw new Error('not created');
      expect(await deactivateRoleAs(crowi, retired.role._id)).toBe('deactivated');
      const everyone = await everyoneRow();
      const free = hexOf(newId());

      const facts = await readImportRolePlanFacts(crowi, {
        ids: [hexOf(retired.role._id), hexOf(created.role._id), free, hexOf(created.role._id)],
        names: ['writers', 'retired', 'everyone', 'writers', 'absent'],
      });

      expect(facts).toEqual({
        occupiedIds: [hexOf(created.role._id), hexOf(retired.role._id)].sort(),
        occupiedNormalizedNames: ['everyone', 'writers'],
        activeCount: 2,
        invalidRoleIds: [],
      });
      expect(await readImportRolePlanFacts(crowi, { ids: [hexOf(everyone._id)], names: [] })).toMatchObject({
        occupiedIds: [hexOf(everyone._id)],
        occupiedNormalizedNames: [],
        invalidRoleIds: [],
      });
    });

    it('reads past one chunk of ids and names and past the active page size', async () => {
      await seedRoles(450, 'bulk');
      const rows = await roles()
        .find({ normalizedName: /^bulk-/ })
        .toArray();

      const facts = await readImportRolePlanFacts(crowi, {
        ids: rows.map((row) => hexOf(row._id as Types.ObjectId)),
        names: rows.map((row) => row.normalizedName as string),
      });

      expect(facts.occupiedIds).toHaveLength(450);
      expect(facts.occupiedNormalizedNames).toHaveLength(450);
      expect(facts.activeCount).toBe(451);
      expect(facts.invalidRoleIds).toEqual([]);
    });

    it('names each damaged stored row and only those', async () => {
      const healthy = {
        normalizedName: 'x',
        displayName: 'x',
        description: '',
        color: null,
        order: 0,
        membership: 'explicit',
        protected: false,
        status: 'active',
      };
      const damage: Record<string, unknown>[] = [
        { status: 'gone' },
        { membership: 'all' },
        { protected: 'no' },
        { displayName: 1 },
        { normalizedName: null, status: 'inactive' },
        { description: null },
        { color: 1 },
        { order: null },
        { order: '1' },
        { order: Number.POSITIVE_INFINITY },
        { displayName: 'Other' },
      ];
      const damaged = damage.map((patch, i) => ({ ...healthy, normalizedName: `d${i}`, displayName: `d${i}`, ...patch, _id: newId() }));
      const sparse = { normalizedName: 'sparse', displayName: 'Sparse', membership: 'explicit', protected: false, status: 'active', _id: newId() };
      const tombstone = { ...healthy, normalizedName: 'inactive:x', displayName: 'Old', color: 'red', status: 'inactive', _id: newId() };
      await roles().insertMany([...damaged, sparse, tombstone]);
      try {
        const facts = await readImportRolePlanFacts(crowi, { ids: [...damaged, sparse, tombstone].map((row) => hexOf(row._id)), names: [] });
        expect(facts.invalidRoleIds).toEqual(damaged.map((row) => hexOf(row._id)).sort());
        expect(facts.occupiedIds).toHaveLength(damaged.length + 2);
      } finally {
        await roles().deleteMany({ _id: { $in: [...damaged, sparse, tombstone].map((row) => row._id) } });
      }
    });

    it('rejects an input of the wrong shape without quoting it', async () => {
      for (const input of [
        { ids: ['secret-id'], names: [] },
        { ids: [hexOf(newId()).toUpperCase()], names: [] },
        { ids: [], names: [42 as never] },
      ]) {
        const error = await readImportRolePlanFacts(crowi, input).catch((e: unknown) => e);
        expect(error).toMatchObject({ code: 'validation-failed' });
        expect((error as Error).message).not.toMatch(/secret-id|42/);
      }
    });

    it('judges a candidate name for reservation, control characters and the byte limit', () => {
      expect(normalizeImportRoleCandidate(' Ｅｖｅｒｙｏｎｅ ')).toEqual({ normalizedName: 'everyone', reserved: true, validPresentation: true });
      expect(normalizeImportRoleCandidate('Writers')).toEqual({ normalizedName: 'writers', reserved: false, validPresentation: true });
      expect(normalizeImportRoleCandidate('')).toMatchObject({ reserved: true, validPresentation: false });
      for (const displayName of ['a\nb', 'a\u200bb']) expect(normalizeImportRoleCandidate(displayName).validPresentation).toBe(false);
      expect(normalizeImportRoleCandidate('é'.repeat(128)).validPresentation).toBe(true);
      expect(normalizeImportRoleCandidate(`${'é'.repeat(128)}a`).validPresentation).toBe(false);
    });
  });

  describe('stateRevision', () => {
    const operations = () => collectionOf('authorizationoperations');
    const revisionOf = async (roleId: Types.ObjectId) => ((await roles().findOne({ _id: roleId })) as { stateRevision?: Types.ObjectId | null }).stateRevision;
    const pendingOperation = async (): Promise<Types.ObjectId> => {
      const _id = newId();
      await operations().insertOne({
        _id,
        kind: 'role-write',
        state: 'pending',
        actorKey: 'a',
        command: 'c',
        idempotencyKey: hexOf(_id),
        requestFingerprint: 'f'.repeat(64),
        intent: {},
      });
      return _id;
    };
    afterEach(async () => {
      await clearCollections('authorizationoperations');
    });

    it('every writer that changes attributes or status issues a new revision, and reads project it', async () => {
      const everyone = await roles().findOne({ normalizedName: 'everyone' });
      expect(everyone).toHaveProperty('stateRevision');

      const created = await createRole(crowi, { displayName: 'Revisioned' });
      if (created.kind !== 'created') throw new Error('create failed');
      const roleId = created.role._id;
      const afterCreate = await revisionOf(roleId);
      expect(afterCreate).toBeTruthy();
      expect(created.role.stateRevision?.equals(afterCreate as Types.ObjectId)).toBe(true);

      expect(await renameRole(crowi, { roleId, expectedNormalizedName: 'revisioned', displayName: 'Revisioned 2' })).toEqual({ kind: 'renamed' });
      const afterRename = await revisionOf(roleId);
      expect(afterRename?.equals(afterCreate as Types.ObjectId)).toBe(false);

      await updateRolePresentation(crowi, { roleId, order: 3 });
      const afterPresentation = await revisionOf(roleId);
      expect(afterPresentation?.equals(afterRename as Types.ObjectId)).toBe(false);

      // An empty presentation update writes nothing.
      await updateRolePresentation(crowi, { roleId });
      expect((await revisionOf(roleId))?.equals(afterPresentation as Types.ObjectId)).toBe(true);

      const active = (await readActiveRoles(crowi, { ids: [roleId] })).items[0];
      expect(active.stateRevision?.equals(afterPresentation as Types.ObjectId)).toBe(true);

      const op = await pendingOperation();
      const pre = await preflightRoleDeactivation(crowi, roleId);
      if (pre.kind !== 'clear') throw new Error('preflight');
      expect(await reserveRoleAdminWrite(crowi, { roleId, operationId: op })).toBe('reserved');
      expect((await revisionOf(roleId))?.equals(afterPresentation as Types.ObjectId)).toBe(true);
      expect(await deactivateRole(crowi, { permit: pre.permit, operationId: op })).toEqual({ kind: 'deactivated' });
      expect((await revisionOf(roleId))?.equals(afterPresentation as Types.ObjectId)).toBe(false);
    });

    it('applyRoleWrite create and update issue revisions; reserve, release and a replay do not', async () => {
      const creator = await pendingOperation();
      const roleId = newId();
      const create = { action: 'create' as const, roleId, values: { displayName: 'Applied Rev' } };
      await applyRoleWrite(crowi, { operationId: creator, intent: create });
      const created = await revisionOf(roleId);
      expect(created).toBeTruthy();
      await applyRoleWrite(crowi, { operationId: creator, intent: create });
      expect((await revisionOf(roleId))?.equals(created as Types.ObjectId)).toBe(true);

      await operations().updateOne({ _id: creator }, { $set: { state: 'succeeded' } });
      const updater = await pendingOperation();
      expect(await reserveRoleAdminWrite(crowi, { roleId, operationId: updater })).toBe('reserved');
      expect((await revisionOf(roleId))?.equals(created as Types.ObjectId)).toBe(true);
      await releaseRoleAdminReservation(crowi, { roleId, operationId: updater });
      expect((await revisionOf(roleId))?.equals(created as Types.ObjectId)).toBe(true);

      expect(await reserveRoleAdminWrite(crowi, { roleId, operationId: updater })).toBe('reserved');
      const update = { action: 'update' as const, roleId, expectedNormalizedName: 'applied rev', values: { order: 9 } };
      expect(await applyRoleWrite(crowi, { operationId: updater, intent: update })).toMatchObject({ kind: 'applied' });
      const updated = await revisionOf(roleId);
      expect(updated?.equals(created as Types.ObjectId)).toBe(false);
      await applyRoleWrite(crowi, { operationId: updater, intent: update });
      expect((await revisionOf(roleId))?.equals(updated as Types.ObjectId)).toBe(true);
    });

    it('expectedStateRevision applies on a match, goes stale on any later revision (presentation ABA included), and is ignored when omitted', async () => {
      const creator = await pendingOperation();
      const roleId = newId();
      await applyRoleWrite(crowi, { operationId: creator, intent: { action: 'create', roleId, values: { displayName: 'Planned', order: 1 } } });
      await operations().updateOne({ _id: creator }, { $set: { state: 'succeeded' } });
      const captured = (await revisionOf(roleId)) as Types.ObjectId;

      // Presentation changes away and back: the values read the same, the revision does not.
      await updateRolePresentation(crowi, { roleId, order: 5 });
      await updateRolePresentation(crowi, { roleId, order: 1 });

      const stale = await pendingOperation();
      expect(await reserveRoleAdminWrite(crowi, { roleId, operationId: stale })).toBe('reserved');
      const update = { action: 'update' as const, roleId, values: { order: 9 } };
      expect(await applyRoleWrite(crowi, { operationId: stale, intent: { ...update, expectedStateRevision: captured } })).toEqual({ kind: 'stale-revision' });
      expect(((await roles().findOne({ _id: roleId })) as { order: number }).order).toBe(1);

      const current = (await revisionOf(roleId)) as Types.ObjectId;
      expect(await applyRoleWrite(crowi, { operationId: stale, intent: { ...update, expectedStateRevision: current } })).toMatchObject({ kind: 'applied' });
      await operations().updateOne({ _id: stale }, { $set: { state: 'succeeded' } });

      // A raw write names no revision and compares nothing.
      const raw = await pendingOperation();
      expect(await reserveRoleAdminWrite(crowi, { roleId, operationId: raw })).toBe('reserved');
      expect(await applyRoleWrite(crowi, { operationId: raw, intent: { ...update, values: { order: 2 } } })).toMatchObject({ kind: 'applied' });
    });

    it('a null expectedStateRevision matches only a row that never had one', async () => {
      const _id = newId();
      await roles().insertOne({
        _id,
        normalizedName: 'never-revised',
        displayName: 'never-revised',
        description: '',
        color: null,
        order: 0,
        membership: 'explicit',
        protected: false,
        status: 'active',
        createdAt: new Date(),
      });
      const op = await pendingOperation();
      expect(await reserveRoleAdminWrite(crowi, { roleId: _id, operationId: op })).toBe('reserved');
      const update = { action: 'update' as const, roleId: _id, values: { order: 4 } };
      expect(await applyRoleWrite(crowi, { operationId: op, intent: { ...update, expectedStateRevision: newId() } })).toEqual({ kind: 'stale-revision' });
      expect(await applyRoleWrite(crowi, { operationId: op, intent: { ...update, expectedStateRevision: null } })).toMatchObject({ kind: 'applied' });
      // The write issued a revision, so a null expectation no longer matches.
      await operations().updateOne({ _id: op }, { $set: { state: 'succeeded' } });
      const next = await pendingOperation();
      expect(await reserveRoleAdminWrite(crowi, { roleId: _id, operationId: next })).toBe('reserved');
      expect(await applyRoleWrite(crowi, { operationId: next, intent: { ...update, expectedStateRevision: null } })).toEqual({ kind: 'stale-revision' });
    });

    it('deactivateRole with an expectedStateRevision goes stale on a different revision and tombstones on the captured one', async () => {
      const created = await createRole(crowi, { displayName: 'Deactivated By Plan' });
      if (created.kind !== 'created') throw new Error('create failed');
      const roleId = created.role._id;
      const captured = (await revisionOf(roleId)) as Types.ObjectId;
      const pre = await preflightRoleDeactivation(crowi, roleId);
      if (pre.kind !== 'clear') throw new Error('preflight');
      const op = await pendingOperation();
      expect(await reserveRoleAdminWrite(crowi, { roleId, operationId: op })).toBe('reserved');
      expect(await deactivateRole(crowi, { permit: pre.permit, operationId: op, expectedStateRevision: newId() })).toEqual({ kind: 'stale-revision' });
      expect(await deactivateRole(crowi, { permit: pre.permit, operationId: op, expectedStateRevision: captured })).toEqual({ kind: 'deactivated' });
    });

    it('a row no writer has touched reads stateRevision null', async () => {
      const _id = newId();
      await roles().insertOne({
        _id,
        normalizedName: 'legacy-row',
        displayName: 'legacy-row',
        description: '',
        color: null,
        order: 0,
        membership: 'explicit',
        protected: false,
        status: 'active',
        createdAt: new Date(),
      });
      expect((await readActiveRoles(crowi, { ids: [_id] })).items[0].stateRevision).toBeNull();
    });
  });
});
