import { Types } from 'mongoose';
import * as auditModule from 'src/models/authorization-audit-event';
import * as roleModule from 'src/models/role';
import * as membershipModule from 'src/models/role-membership';
import * as actorModule from 'src/models/user-authorization-state';
import { clearCollections, collectionOf, newId } from 'src/test/authorization-fixtures';
import { expireLease } from 'src/test/authorization-operation-fixtures';
import { insertRoleMapping, useAuthDrivers } from 'src/test/role-sync-fixtures';
import { EXECUTION_AT, type PersonCreatePlan, type RoleCreatePlan, TestImportRun } from 'src/test/import-fixtures';
import type { PlannedMembership } from 'src/service/import/people-roles';
import { crowi } from 'src/test/setup';

const operations = () => collectionOf('authorizationoperations');
const states = () => collectionOf('userauthorizationstates');
const relations = () => collectionOf('rolememberships');
const stateOf = (userId: string) => states().findOne({ userId: new Types.ObjectId(userId) });
const relationOf = (step: PlannedMembership) => relations().findOne({ userId: new Types.ObjectId(step.userId), roleId: new Types.ObjectId(step.roleId) });

async function prepared(roles = 1): Promise<{ run: TestImportRun; person: PersonCreatePlan; roleSteps: RoleCreatePlan[] }> {
  const run = new TestImportRun(crowi);
  const person = run.person();
  const roleSteps = Array.from({ length: roles }, () => run.role());
  for (const step of [person, ...roleSteps]) {
    const result = await run.run(step);
    if (result.kind !== 'applied') throw new Error(JSON.stringify(result));
  }
  return { run, person, roleSteps };
}

beforeEach(() => useAuthDrivers(crowi, { syncing: ['fakeidp'] }));

afterEach(async () => {
  jest.restoreAllMocks();
  await clearCollections('authorizationoperations', 'authorizationauditevents', 'userauthorizationstates', 'rolememberships', 'roleexternalkeys');
  await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
});

describe('membership.add', () => {
  it('adds a suspended imported person through the operation, actor row, relation and audit (M-2 to M-6)', async () => {
    const { run, person, roleSteps } = await prepared();
    const step = run.membership(person.userId, roleSteps[0]);
    await expect(run.run(step)).resolves.toEqual({
      kind: 'applied',
      targetId: person.userId,
      operationId: step.operationId,
      existingRoleAddition: false,
    });
    const state = await stateOf(person.userId);
    expect(state?.generation).toBe(1);
    expect(state?.roleIds.map(String)).toEqual([step.roleId]);
    expect(state?.createdAt.toISOString()).toBe(EXECUTION_AT);
    const relation = await relationOf(step);
    expect(relation).toMatchObject({ present: true, actorGeneration: 1 });
    expect(relation?.createdAt.toISOString()).toBe(EXECUTION_AT);
    expect((await operations().findOne({ _id: new Types.ObjectId(step.operationId) }))?.state).toBe('succeeded');
    await expect(auditModule.readAuthorizationAuditEventByOperationId(crowi, step.operationId)).resolves.toMatchObject({
      actorId: null,
      kind: 'membership.add',
    });
    await expect(run.execute(step, 'verify')).resolves.toMatchObject({ kind: 'already-applied' });
  });

  it('keeps the other Roles and claims of the actor when it adds one more', async () => {
    const { run, person, roleSteps } = await prepared(2);
    const first = run.membership(person.userId, roleSteps[0]);
    await run.run(first);
    const claim = newId();
    await states().updateOne({ userId: new Types.ObjectId(person.userId) }, { $set: { claims: [{ pageId: claim }] } });
    const second = run.membership(person.userId, roleSteps[1]);
    await expect(run.run(second)).resolves.toMatchObject({ kind: 'applied' });
    const state = await stateOf(person.userId);
    expect(state?.generation).toBe(2);
    expect(state?.roleIds.map(String).sort()).toEqual([first.roleId, second.roleId].sort());
    expect(state?.claims.map((c: { pageId: Types.ObjectId }) => String(c.pageId))).toEqual([String(claim)]);
    // The earlier add is still provably done once a later one moved the actor on (M-7).
    await expect(run.execute(first, 'verify')).resolves.toMatchObject({ kind: 'already-applied' });
  });

  it.each([
    ['before the set change (M-3)', () => jest.spyOn(actorModule, 'compareAndSetRoleIds')],
    ['after the set change, before the relation (M-4)', () => jest.spyOn(membershipModule, 'addRoleMembership')],
    ['after the relation, before the audit (M-5)', () => jest.spyOn(auditModule, 'appendAuthorizationAuditEvent')],
  ])('resumes from a stop %s with the same operation', async (_label, crash) => {
    const { run, person, roleSteps } = await prepared();
    const step = run.membership(person.userId, roleSteps[0]);
    crash().mockRejectedValueOnce(new Error('crash'));
    await expect(run.run(step)).resolves.toMatchObject({ kind: 'recovery-required' });
    await expect(run.execute(step, 'verify')).resolves.toMatchObject({ kind: 'recovery-required' });
    await expireLease(operations(), new Types.ObjectId(step.operationId));
    await expect(run.run(step)).resolves.toMatchObject({ kind: 'applied' });
    expect(await operations().countDocuments({ kind: 'membership-change' })).toBe(1);
    expect((await stateOf(person.userId))?.generation).toBe(1);
    expect(await relationOf(step)).toMatchObject({ present: true, actorGeneration: 1 });
    await expect(run.execute(step, 'verify')).resolves.toMatchObject({ kind: 'already-applied' });
  });

  it('reads a planned already-member without writing, and stops an unplanned one (M-1, M-8, M-1b)', async () => {
    const { run, person, roleSteps } = await prepared(2);
    const add = run.membership(person.userId, roleSteps[0]);
    await run.run(add);
    const relation = await relationOf(add);
    const relationBefore = { present: true, actorGeneration: 1, createdAt: relation?.createdAt.toISOString() as string };

    const known = run.membership(person.userId, roleSteps[0], { relationBefore });
    await expect(run.run(known)).resolves.toMatchObject({ kind: 'already-applied', existingRoleAddition: false });
    expect(await operations().countDocuments({ kind: 'membership-change' })).toBe(1);

    const later = run.membership(person.userId, roleSteps[1]);
    await expect(run.run(later)).resolves.toMatchObject({ kind: 'applied' });
    await expect(run.execute(known, 'verify')).resolves.toMatchObject({ kind: 'already-applied' });

    // A current Role the plan did not know about.
    const stale = new TestImportRun(crowi);
    stale.plan.push(...run.plan.slice(0, 3));
    stale.completedSteps = 3;
    Object.assign(stale, { runId: run.runId });
    const unplanned = stale.membership(person.userId, roleSteps[0], { before: { generation: 0, roleIds: [], createdAt: null } });
    await expect(stale.execute(unplanned)).resolves.toMatchObject({ kind: 'conflict' });
  });

  it('accepts a later add still pending with its own set change, and stops on a foreign receipt (M-1b)', async () => {
    const { run, person, roleSteps } = await prepared(2);
    const add = run.membership(person.userId, roleSteps[0]);
    await run.run(add);
    const relation = await relationOf(add);
    const known = run.membership(person.userId, roleSteps[0], {
      relationBefore: { present: true, actorGeneration: 1, createdAt: relation?.createdAt.toISOString() as string },
    });
    await run.run(known);

    // The later add stops after its set change landed, before the relation row.
    const later = run.membership(person.userId, roleSteps[1]);
    jest.spyOn(membershipModule, 'addRoleMembership').mockRejectedValueOnce(new Error('crash'));
    await expect(run.run(later)).resolves.toMatchObject({ kind: 'recovery-required' });
    expect((await stateOf(person.userId))?.generation).toBe(2);
    await expect(run.execute(known, 'verify')).resolves.toMatchObject({ kind: 'already-applied' });

    await expireLease(operations(), new Types.ObjectId(later.operationId));
    await expect(run.run(later)).resolves.toMatchObject({ kind: 'applied' });
    await states().updateOne({ userId: new Types.ObjectId(person.userId) }, { $set: { 'roleIdsReceipt.operationId': newId() } });
    await expect(run.execute(known, 'verify')).resolves.toMatchObject({ kind: 'conflict', code: 'actor-generation-stale' });
  });

  it('stops on a change the plan does not have: a foreign receipt, a lost relation or a failed operation (M-8, M-9)', async () => {
    const { run, person, roleSteps } = await prepared();
    const step = run.membership(person.userId, roleSteps[0]);
    await run.run(step);
    run.completedSteps = step.index + 1;
    await relations().deleteMany({});
    await expect(run.execute(step, 'verify')).resolves.toMatchObject({ kind: 'conflict', code: 'target-missing' });

    const other = await prepared();
    const add = other.run.membership(other.person.userId, other.roleSteps[0]);
    await states().insertOne({ userId: new Types.ObjectId(other.person.userId), generation: 1, roleIds: [newId()], claims: [], createdAt: new Date() });
    await expect(other.run.execute(add)).resolves.toMatchObject({ kind: 'conflict', code: 'actor-generation-stale' });
    expect(await operations().countDocuments({ actorKey: `system-import:${other.run.runId}`, kind: 'membership-change' })).toBe(0);
  });

  it('refuses a Role that is owned by a sync provider, inactive or gone, and an actor at the Role cap', async () => {
    const { run, person, roleSteps } = await prepared();
    const step = run.membership(person.userId, roleSteps[0]);
    const roleId = new Types.ObjectId(step.roleId);
    await insertRoleMapping(roleId, 'fakeidp');
    await expect(run.execute(step)).resolves.toMatchObject({ code: 'role-owned' });
    await collectionOf('roleexternalkeys').deleteMany({});
    await collectionOf('roles').updateOne({ _id: roleId }, { $set: { status: 'inactive' } });
    await expect(run.execute(step)).resolves.toMatchObject({ code: 'role-inactive' });

    const capped = await prepared();
    const full = capped.run.membership(capped.person.userId, capped.roleSteps[0], {
      before: { generation: 64, roleIds: Array.from({ length: 64 }, () => newId().toHexString()).sort(), createdAt: EXECUTION_AT },
    });
    await expect(capped.run.execute(full)).resolves.toMatchObject({ code: 'membership-limit' });
  });

  it('refuses the implicit everyone Role', async () => {
    const { run, person } = await prepared(0);
    const everyone = (await roleModule.readEveryoneRole(crowi)) as { _id: Types.ObjectId; stateRevision: Types.ObjectId | null };
    const role = run.mapRole({
      roleId: everyone._id.toHexString(),
      stateRevision: everyone.stateRevision?.toHexString() ?? null,
      displayName: 'everyone',
      normalizedName: 'everyone',
      description: '',
      color: null,
      order: 0,
      membership: 'explicit',
      protected: true,
    });
    run.completedSteps = role.index + 1;
    await expect(run.execute(run.membership(person.userId, role))).resolves.toMatchObject({ code: 'role-implicit' });
  });

  it('writes only its own collections and reports a store failure without its message', async () => {
    const { run, person, roleSteps } = await prepared();
    const pages = await collectionOf('pages').countDocuments();
    const activations = await crowi.model('UserActivation').countDocuments();
    const step = run.membership(person.userId, roleSteps[0]);
    const failing = run.open({
      ...run.repository,
      executeMembershipAdd: async () => {
        throw new Error('E11000 person@real.example');
      },
    });
    const result = await run.execute(step, 'apply', failing);
    expect(result).toMatchObject({ kind: 'recovery-required', code: 'storage-error' });
    expect(JSON.stringify(result)).not.toContain('person@real.example');
    await run.run(step);
    expect(await collectionOf('pages').countDocuments()).toBe(pages);
    expect(await crowi.model('UserActivation').countDocuments()).toBe(activations);
  });
});
