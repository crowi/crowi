import { Types } from 'mongoose';
import * as auditModule from 'src/models/authorization-audit-event';
import { readAuthorizationAuditEventByOperationId } from 'src/models/authorization-audit-event';
import * as roleModule from 'src/models/role';
import { createAdminAuthorizationDispatcher, createRoleWriteResumer } from 'src/service/page-access/admin-operations';
import { sweepAuthorizationOperations } from 'src/service/page-access/authorization-operations';
import { classifyRecoveryRepair } from 'src/service/page-access/recovery-repair';
import { clearCollections, collectionOf, newId } from 'src/test/authorization-fixtures';
import { expireLease } from 'src/test/authorization-operation-fixtures';
import { insertRoleMapping, useAuthDrivers } from 'src/test/role-sync-fixtures';
import { EXECUTION_AT, type RoleCreatePlan, TestImportRun, uniqueName } from 'src/test/import-fixtures';
import { crowi } from 'src/test/setup';

const operations = () => collectionOf('authorizationoperations');
const roles = () => collectionOf('roles');
const roleRow = (id: string) => roles().findOne({ _id: new Types.ObjectId(id) });
const operationRow = (id: string) => operations().findOne({ _id: new Types.ObjectId(id) });
const expire = async (step: RoleCreatePlan) => {
  await expireLease(operations(), new Types.ObjectId(step.operationId));
};

afterEach(async () => {
  jest.restoreAllMocks();
  await clearCollections('authorizationoperations', 'authorizationauditevents', 'roleexternalkeys');
  await roles().deleteMany({ normalizedName: { $ne: 'everyone' } });
});

describe('role.create', () => {
  it('creates the Role under the planned id, revision and time with its receipt, system audit and finished operation (R-1)', async () => {
    const run = new TestImportRun(crowi);
    const step = run.role();
    await expect(run.run(step)).resolves.toEqual({ kind: 'applied', targetId: step.roleId, operationId: step.operationId });

    const row = await roleRow(step.roleId);
    expect(row).toMatchObject({ normalizedName: step.normalizedName, membership: 'explicit', protected: false, status: 'active', order: 3 });
    expect(row?.stateRevision.toHexString()).toBe(step.stateRevision);
    expect(row?.createdAt.toISOString()).toBe(EXECUTION_AT);
    expect(row?.adminWrite).toMatchObject({ phase: 'applied' });
    const operation = await operationRow(step.operationId);
    expect(operation).toMatchObject({ state: 'succeeded', actorKey: `system-import:${run.runId}`, command: 'import.roles.create' });
    expect(operation?.createdAt.toISOString()).toBe(EXECUTION_AT);
    await expect(readAuthorizationAuditEventByOperationId(crowi, step.operationId)).resolves.toMatchObject({
      actorId: null,
      kind: 'role.create',
      detail: 'system-import',
    });
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'already-applied' });
  });

  it.each([
    ['before the domain write (R-2)', () => jest.spyOn(roleModule, 'applyRoleWrite')],
    ['after the insert, before the audit row (R-3)', () => jest.spyOn(auditModule, 'appendAuthorizationAuditEvent')],
  ])('resumes from a stop %s with the same ids and no second Role or audit', async (_label, crash) => {
    const run = new TestImportRun(crowi);
    const step = run.role();
    crash().mockRejectedValueOnce(new Error('crash'));
    await expect(run.run(step)).resolves.toMatchObject({ kind: 'recovery-required' });
    // The lease of the stopped holder is still live.
    await expect(run.run(step)).resolves.toMatchObject({ kind: 'recovery-required', code: 'operation-busy' });
    await expire(step);
    await expect(run.run(step)).resolves.toMatchObject({ kind: 'applied' });
    expect(await operations().countDocuments({})).toBe(1);
    expect(await roles().countDocuments({ normalizedName: step.normalizedName })).toBe(1);
    expect(await collectionOf('authorizationauditevents').countDocuments({})).toBe(1);
    await expect(run.execute(step, 'verify')).resolves.toMatchObject({ kind: 'already-applied' });
  });

  it('is not advanced by the generic resumer, the sweep or a repair; only the same plan resumes it (AC-16)', async () => {
    const run = new TestImportRun(crowi);
    const step = run.role();
    jest.spyOn(roleModule, 'applyRoleWrite').mockRejectedValueOnce(new Error('crash'));
    await run.run(step);
    await expire(step);
    const operation = await operationRow(step.operationId);
    const dispatcher = createAdminAuthorizationDispatcher(crowi);

    const sweep = await sweepAuthorizationOperations(crowi, dispatcher);
    expect(sweep.counts).toMatchObject({ resumed: 0, pending: 1 });
    await expect(createRoleWriteResumer().resume(crowi, operation as never, operation?.lease.token)).resolves.toBe('pending');
    const preview = await classifyRecoveryRepair(crowi, { kind: 'resume-operation', operationId: step.operationId } as never);
    expect(preview.preview).toMatchObject({ executable: false, code: 'REPAIR_MAINTENANCE_REQUIRED' });
    expect(await roleRow(step.roleId)).toBeNull();

    await expect(run.run(step)).resolves.toMatchObject({ kind: 'applied' });
  });

  it.each([
    ['role-reserved', (run: TestImportRun) => run.role({ displayName: 'everyone', normalizedName: 'everyone' })],
    [
      'role-name-taken',
      (run: TestImportRun) => {
        const name = uniqueName('taken');
        return run.role({ displayName: name, normalizedName: name });
      },
    ],
    ['role-limit', (run: TestImportRun) => run.role()],
  ] as const)('stops at %s before beginning, and again as a failed operation when the core refuses (R-0, R-6a)', async (code, plan) => {
    const run = new TestImportRun(crowi);
    const step = plan(run);
    if (code === 'role-name-taken') await roleModule.createRole(crowi, { displayName: step.displayName });
    // As many active Roles as the wiki allows.
    if (code === 'role-limit')
      await roles().insertMany(
        Array.from({ length: 1024 }, () => {
          const name = uniqueName('filler');
          return { normalizedName: name, displayName: name, membership: 'explicit', status: 'active' };
        }),
      );
    const stop = { kind: 'recovery-required', code, targetId: step.roleId, operationId: step.operationId };
    await expect(run.run(step)).resolves.toEqual(stop);
    expect(await operations().countDocuments({})).toBe(0);

    // The check before begin passes, and the core refuses inside the operation.
    const reader = run.repository.readRoleCreation;
    let first = true;
    const racing = new TestImportRun(crowi, (repository) => ({
      ...repository,
      readRoleCreation: async (context, planned) => {
        const evidence = await reader(context, planned);
        if (!first) return evidence;
        first = false;
        return { ...evidence, reservedName: false, nameTaken: false, atCapacity: false };
      },
    }));
    const raced = racing.role({ displayName: step.displayName, normalizedName: step.normalizedName });
    await expect(racing.run(raced)).resolves.toMatchObject({ kind: 'recovery-required', code });
    await expect(racing.run(raced)).resolves.toMatchObject({ kind: 'recovery-required', code });
    expect(await operations().countDocuments({})).toBe(1);
  });

  it('reports a changed Role, a foreign audit row and a vanished completed Role as conflicts (R-5, R-6)', async () => {
    const run = new TestImportRun(crowi);
    const step = run.role();
    await run.run(step);
    run.completedSteps = 1;
    await roles().updateOne({ _id: new Types.ObjectId(step.roleId) }, { $set: { description: 'edited' } });
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'target-changed' });
    await roles().deleteOne({ _id: new Types.ObjectId(step.roleId) });
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'target-missing' });
    await collectionOf('authorizationauditevents').updateOne({}, { $set: { actorId: newId(), detail: null } });
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'audit-conflict' });
  });
});

describe('role.map', () => {
  beforeEach(() => useAuthDrivers(crowi, { syncing: ['fakeidp'] }));

  const identityOf = async (roleId: Types.ObjectId) => {
    const [role] = (await roleModule.readActiveRoles(crowi, { ids: [roleId] })).items;
    return {
      roleId: roleId.toHexString(),
      stateRevision: role.stateRevision?.toHexString() ?? null,
      displayName: role.displayName,
      normalizedName: role.normalizedName,
      description: role.description,
      color: role.color,
      order: role.order,
      membership: 'explicit' as const,
      protected: role.protected,
    };
  };
  const makeRole = async () => {
    const created = await roleModule.createRole(crowi, { displayName: uniqueName('existing') });
    if (created.kind !== 'created') throw new Error(created.kind);
    return created.role._id;
  };

  it('reads an unchanged, unowned, active Role and refuses a changed, owned, busy or missing one (X)', async () => {
    const roleId = await makeRole();
    const identity = await identityOf(roleId);
    const stop = (expected = identity) => {
      const run = new TestImportRun(crowi);
      return run.execute(run.mapRole(expected));
    };
    await expect(stop()).resolves.toMatchObject({ kind: 'already-applied' });
    await expect(stop({ ...identity, description: 'other' })).resolves.toMatchObject({ code: 'target-changed' });
    await expect(stop({ ...identity, roleId: newId().toHexString() })).resolves.toMatchObject({ code: 'target-missing' });
    await roles().updateOne({ _id: roleId }, { $set: { adminWrite: { operationId: newId(), phase: 'reserved' } } });
    await expect(stop()).resolves.toMatchObject({ kind: 'recovery-required', code: 'operation-busy' });
    await roles().updateOne({ _id: roleId }, { $set: { adminWrite: null } });
    await insertRoleMapping(roleId, 'fakeidp');
    await expect(stop()).resolves.toMatchObject({ code: 'role-owned' });
    await collectionOf('roleexternalkeys').deleteMany({});
    await roles().updateOne({ _id: roleId }, { $set: { status: 'inactive' } });
    await expect(stop()).resolves.toMatchObject({ code: 'role-inactive' });
  });

  it('refuses the implicit everyone Role', async () => {
    const everyone = (await roleModule.readEveryoneRole(crowi)) as { _id: Types.ObjectId };
    const run = new TestImportRun(crowi);
    const identity = { ...(await identityOf(everyone._id)), normalizedName: 'everyone', displayName: 'everyone' };
    await expect(run.execute(run.mapRole(identity))).resolves.toMatchObject({ code: 'role-implicit' });
  });
});
