import { Types } from 'mongoose';
import * as roleModule from 'src/models/role';
import type { ImportRoleUse, PlannedRole } from 'src/service/import/people-roles';
import { ensureAccessPolicyBootstrap } from 'src/service/page-access/access-policy-bootstrap';
import * as adminRoleReads from 'src/service/page-access/admin-role-reads';
import { binding, clearCollections, collectionOf, publishPolicy } from 'src/test/authorization-fixtures';
import { TestImportRun, uniqueName } from 'src/test/import-fixtures';
import { crowi } from 'src/test/setup';

afterEach(async () => {
  jest.restoreAllMocks();
  await clearCollections(
    'authorizationoperations',
    'authorizationauditevents',
    'userauthorizationstates',
    'rolememberships',
    'pageaccesspolicies',
    'pageaccessgrants',
    'pageaccesssnapshotmanifests',
  );
  await collectionOf('roles').deleteMany({ normalizedName: { $ne: 'everyone' } });
});

beforeAll(async () => {
  await ensureAccessPolicyBootstrap(crowi);
});

async function mappedSetup(policies: number) {
  const created = await roleModule.createRole(crowi, { displayName: uniqueName('mapped') });
  if (created.kind !== 'created') throw new Error(created.kind);
  const role = created.role;
  for (let i = 0; i < policies; i++) await publishPolicy(crowi, [binding('role', role._id, i === 0 ? 'manage' : 'read')]);
  const run = new TestImportRun(crowi);
  const person = run.person();
  await run.run(person);
  const mapped = run.mapRole({
    roleId: role._id.toHexString(),
    stateRevision: role.stateRevision?.toHexString() ?? null,
    displayName: role.displayName,
    normalizedName: role.normalizedName,
    description: role.description,
    color: role.color,
    order: role.order,
    membership: 'explicit',
    protected: false,
  });
  await run.run(mapped);
  const uses: ImportRoleUse[] = [];
  for await (const use of run.repository.readMappedRoleUses(role._id.toHexString())) uses.push(use);
  return { run, person, role, mapped: mapped as PlannedRole, uses };
}

describe('mapped Role uses', () => {
  it('reads every policy head across pages and marks an addition to an existing Role', async () => {
    // More than one page of policy heads (the adapter reads 100 at a time).
    const pages = jest.spyOn(adminRoleReads, 'readRolePolicyUsePage');
    const { run, person, mapped, uses } = await mappedSetup(105);
    expect(pages.mock.calls.length).toBeGreaterThan(1);
    expect(uses).toHaveLength(105);
    expect(uses.filter((use) => use.level === 'manage')).toHaveLength(1);
    expect(uses.map((use) => use.policyId)).toEqual([...uses.map((use) => use.policyId)].sort());
    const step = run.membership(person.userId, mapped, { existingPolicyUses: uses });
    await expect(run.run(step)).resolves.toMatchObject({ kind: 'applied', existingRoleAddition: true });
  });

  it('stops when the use changed since the plan, and ignores only planned new policies when verifying', async () => {
    const { run, person, role, mapped, uses } = await mappedSetup(1);
    const added = await publishPolicy(crowi, [binding('role', role._id, 'read')]);
    const step = run.membership(person.userId, mapped, { existingPolicyUses: uses });
    run.plannedPolicies.add(added._id.toHexString());
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'policy-use-changed' });
    run.plannedPolicies.clear();
    await collectionOf('pageaccesspolicies').deleteOne({ _id: added._id });
    await run.run(step);
    const later = await publishPolicy(crowi, [binding('role', role._id, 'read')]);
    await expect(run.execute(step, 'verify')).resolves.toMatchObject({ code: 'policy-use-changed' });
    run.plannedPolicies.add(later._id.toHexString());
    await expect(run.execute(step, 'verify')).resolves.toMatchObject({ kind: 'already-applied' });
  });

  it('stops on a policy head that cannot be verified', async () => {
    const { run, person, mapped, uses } = await mappedSetup(1);
    await collectionOf('pageaccessgrants').deleteMany({ policyId: new Types.ObjectId(uses[0].policyId) });
    const step = run.membership(person.userId, mapped, { existingPolicyUses: uses });
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'policy-use-changed' });
  });
});
