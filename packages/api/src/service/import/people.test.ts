import { Types } from 'mongoose';
import * as auditModule from 'src/models/authorization-audit-event';
import { readAuthorizationAuditEventByOperationId } from 'src/models/authorization-audit-event';
import { clearCollections, collectionOf, makeUser } from 'src/test/authorization-fixtures';
import { captureDebug } from 'src/test/capture-debug';
import { captureWarnings } from 'src/test/capture-warnings';
import { EXECUTION_AT, hexId, TestImportRun, uniqueName } from 'src/test/import-fixtures';
import { crowi } from 'src/test/setup';

const users = () => collectionOf('users');
const stored = (userId: string) => users().findOne({ _id: new Types.ObjectId(userId) });
const inventory = async () => ({
  activations: await crowi.model('UserActivation').countDocuments(),
  identities: await crowi.model('UserIdentity').countDocuments(),
  pages: await collectionOf('pages').countDocuments(),
  operations: await collectionOf('authorizationoperations').countDocuments(),
  memberships: await collectionOf('rolememberships').countDocuments(),
  states: await collectionOf('userauthorizationstates').countDocuments(),
});

afterEach(async () => {
  jest.restoreAllMocks();
  await clearCollections('authorizationoperations', 'authorizationauditevents');
});

describe('person.create', () => {
  it('inserts one inert suspended account and one system audit row, and nothing else (P-1)', async () => {
    const run = new TestImportRun(crowi);
    const step = run.person();
    const before = await inventory();
    const send = jest.spyOn(crowi.getMailer(), 'send');

    await expect(run.run(step)).resolves.toEqual({ kind: 'applied', targetId: step.userId, operationId: step.auditOperationId });

    const row = await stored(step.userId);
    expect(row).toMatchObject({
      name: step.name,
      username: step.username,
      email: `imported-${step.userId}@import.invalid`,
      status: 3,
      admin: false,
      emailConfirmedAt: null,
      importProvenance: { runId: run.runId, sourceRefDigest: step.sourceRefDigest },
    });
    expect(row?.createdAt.toISOString()).toBe(EXECUTION_AT);
    for (const field of ['password', 'userId', 'googleId', 'githubId', 'image', 'introduction', 'authVersion', 'mfa']) expect(row).not.toHaveProperty(field);
    await expect(readAuthorizationAuditEventByOperationId(crowi, step.auditOperationId)).resolves.toMatchObject({
      actorId: null,
      kind: 'user.import',
      detail: 'system-import',
    });
    expect(await inventory()).toEqual(before);
    expect(send).not.toHaveBeenCalled();
    await expect(run.execute(step, 'verify')).resolves.toMatchObject({ kind: 'already-applied' });
  });

  it('resumes from a stop after the insert and after the audit row with the same id and marker (P-2, P-3)', async () => {
    const run = new TestImportRun(crowi);
    const step = run.person();
    jest.spyOn(auditModule, 'appendAuthorizationAuditEvent').mockRejectedValueOnce(new Error('crash'));
    await expect(run.run(step)).resolves.toEqual({
      kind: 'recovery-required',
      code: 'storage-error',
      targetId: step.userId,
      operationId: step.auditOperationId,
    });
    await expect(run.execute(step, 'verify')).resolves.toMatchObject({ kind: 'recovery-required' });
    await expect(run.run(step)).resolves.toMatchObject({ kind: 'applied' });
    run.completedSteps = 0;
    await expect(run.run(step)).resolves.toMatchObject({ kind: 'already-applied' });
    expect(await users().countDocuments({ username: step.username })).toBe(1);
  });

  it('stops on a case-only username owner, on a held audit operation id and on a changed or vanished account (P-4, P-5)', async () => {
    const run = new TestImportRun(crowi);
    const owner = await makeUser(crowi);
    const taken = run.person({ username: (await stored(owner._id.toHexString()))?.username.toUpperCase() });
    await expect(run.execute(taken)).resolves.toMatchObject({ kind: 'conflict', code: 'identity-taken' });
    expect(await stored(taken.userId)).toBeNull();

    const held = new TestImportRun(crowi);
    const step = held.person();
    await held.run(step);
    held.completedSteps = 0;
    await collectionOf('authorizationoperations').insertOne({ _id: new Types.ObjectId(step.auditOperationId), actorKey: hexId(), state: 'pending' });
    await expect(held.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'operation-conflict' });
    await collectionOf('authorizationauditevents').deleteMany({});
    await expect(held.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'operation-conflict' });
    await collectionOf('authorizationoperations').deleteMany({});
    await held.run(step);

    await users().updateOne({ _id: new Types.ObjectId(step.userId) }, { $set: { password: 'x' } });
    held.completedSteps = 0;
    await expect(held.execute(step)).resolves.toMatchObject({ kind: 'conflict', code: 'target-changed' });
    held.completedSteps = 1;
    await users().deleteOne({ _id: new Types.ObjectId(step.userId) });
    await expect(held.execute(step, 'verify')).resolves.toMatchObject({ kind: 'conflict', code: 'target-missing' });
    expect(await stored(step.userId)).toBeNull();
  });

  it('refuses plan values it cannot store', async () => {
    const run = new TestImportRun(crowi);
    await expect(run.execute(run.person({ name: 'bad\u0001name' }))).resolves.toMatchObject({ code: 'plan-value-invalid' });
    run.plan.length = 0;
    await expect(run.execute(run.person({ username: 'no spaces allowed' }))).resolves.toMatchObject({ code: 'plan-value-invalid' });
  });

  it('writes nothing for a lost claim, another index or a verify', async () => {
    const run = new TestImportRun(crowi);
    const step = run.person();
    run.claimLost = true;
    await expect(run.execute(step)).resolves.toMatchObject({ code: 'authority-invalid' });
    run.claimLost = false;
    await expect(run.execute(step, 'verify')).resolves.toMatchObject({ kind: 'recovery-required' });
    run.verifyOnly = true;
    await expect(run.execute(step)).resolves.toMatchObject({ kind: 'recovery-required' });
    expect(await stored(step.userId)).toBeNull();
  });

  it('keeps names, addresses and source digests out of results and logs when the store fails', async () => {
    const driverError = `E11000 ${uniqueName('secret')} person@real.example ${'a'.repeat(64)}`;
    const run = new TestImportRun(crowi, (repository) => ({
      ...repository,
      insertPerson: async () => {
        throw new Error(driverError);
      },
    }));
    const step = run.person({ name: 'Private Person' });
    const warnings = captureWarnings();
    const { logged, restore } = captureDebug();
    const result = await run.execute(step);
    restore();

    expect(result).toEqual({ kind: 'recovery-required', code: 'storage-error', targetId: step.userId, operationId: step.auditOperationId });
    expect(warnings).toEqual([
      {
        message: 'import step stopped',
        data: { index: step.index, kind: step.kind, code: 'storage-error', targetId: step.userId, operationId: step.auditOperationId },
      },
    ]);
    const output = JSON.stringify([warnings, logged]);
    for (const value of ['person@real.example', 'Private Person', step.sourceRefDigest, step.username]) expect(output).not.toContain(value);
  });
});

describe('person.map', () => {
  const identityOf = async (userId: Types.ObjectId) => {
    const row = await stored(userId.toHexString());
    return {
      userId: userId.toHexString(),
      username: row?.username,
      name: row?.name,
      email: row?.email,
      status: row?.status,
      admin: row?.admin === true,
    };
  };

  it('only reads the exact account the plan saw (X-1)', async () => {
    const run = new TestImportRun(crowi);
    const user = await makeUser(crowi);
    const before = await stored(user._id.toHexString());
    const step = run.mapPerson(await identityOf(user._id));
    await expect(run.run(step)).resolves.toEqual({ kind: 'already-applied', targetId: user._id.toHexString() });
    expect(await stored(user._id.toHexString())).toEqual(before);
    expect(await collectionOf('authorizationauditevents').countDocuments()).toBe(0);
  });

  it('refuses a changed, a missing, an invited and an email-only match (X-2)', async () => {
    const user = await makeUser(crowi);
    const identity = await identityOf(user._id);
    const stop = async (expected: typeof identity) => {
      const run = new TestImportRun(crowi);
      return run.execute(run.mapPerson(expected));
    };
    await expect(stop({ ...identity, name: 'Somebody Else' })).resolves.toMatchObject({ code: 'target-changed' });
    await expect(stop({ ...identity, userId: hexId() })).resolves.toMatchObject({ code: 'target-missing' });
    await users().updateOne({ _id: user._id }, { $set: { status: 5 } });
    await expect(stop({ ...identity, status: 5 })).resolves.toMatchObject({ code: 'target-changed' });
  });
});
