import mongoose, { Types } from 'mongoose';
import request from 'supertest';
import { ALL_BOOT_STEPS } from 'src/crowi/boot-steps';
import { authorizationCutover } from 'src/migration/migrations/authorization-cutover';
import { readActivationAndCutover } from 'src/models/authorization-activation-state';
import { readPolicyByScope } from 'src/models/page-access-policy';
import { setPageWriteBoundaryMode } from 'src/models/page-write-boundary';
import { readRequestAuthority } from 'src/service/page-authorization-evaluator';
import { binding, makeUser, newId, pageUnder, publishPolicy, resetNonRootPolicies } from 'src/test/authorization-fixtures';
import { ALL_CUTOVER_MIGRATION_IDS, applyById, resetCutover } from 'src/test/cutover-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import * as loggerModule from 'src/util/logger';
import { ACTIVATION_CLOSURE_CHECKS, getActivationSnapshot } from './activation-arm';
import { runCutoverRollback } from './cutover-maintenance';
import { getCutoverSnapshot } from './cutover-state';
import { establishFreshInstallAuthority, FRESH_INSTALL_PLUGIN_INVENTORY } from './fresh-install-authority';

const ACTIVATION = 'authorizationactivationstates';
const ALL_ON = { 'revision-staging': true, 'page-marker-producers': true, 'model-authority': true };
const ALL_OFF = { 'revision-staging': false, 'page-marker-producers': false, 'model-authority': false };

const db = () => {
  const handle = mongoose.connection.db;
  if (!handle) throw new Error('no database');
  return handle;
};
const rows = () => db().collection<{ _id: string } & Record<string, unknown>>(ACTIVATION);

/** Make this file's database look like one nothing has been installed on yet. */
async function makePristine(): Promise<void> {
  await db()
    .dropCollection(ACTIVATION)
    .catch(() => undefined);
  await db().collection('users').deleteMany({});
  await db().collection('pages').deleteMany({});
  await db().collection('configs').deleteMany({ ns: 'crowi' });
  await resetNonRootPolicies();
}

function captureWarnings(): { message: string; data?: Record<string, unknown> }[] {
  const warnings: { message: string; data?: Record<string, unknown> }[] = [];
  jest.spyOn(loggerModule, 'createLogger').mockImplementation(() => ({
    debug: () => undefined,
    info: () => undefined,
    warn: (message: string, data?: Record<string, unknown>) => {
      warnings.push({ message, data });
    },
    error: () => undefined,
  }));
  return warnings;
}

/** Run the server's two authority boot steps on this file's Crowi, as a fresh process would. */
async function bootAuthority(): Promise<void> {
  for (const name of ['activationState', 'cutoverState']) {
    const step = ALL_BOOT_STEPS.find((candidate) => candidate.name === name);
    if (!step) throw new Error(`no boot step ${name}`);
    await step.run(crowi, { mode: 'server' });
  }
}

/** Both processes refuse: the server's whole authority boot, and the cutover step as the admin CLI runs it. */
async function expectActivationRowMissing(): Promise<void> {
  const refusal = {
    code: 'cutover-state-corrupt',
    detail: {
      reason: 'activation-row-missing',
      remedy:
        'Pages point to access policies, or page-scope policies exist, but the authorizationactivationstates row is missing, so this database cannot be read as legacy. Stop every replica and restore the database, that row included, from one backup taken at a single point in time; if the row never existed because authorization-backfill ran before any other upgrade migration, restore the backup taken before authorization-backfill. If you deleted the row on a wiki that was installed under the model authority, load the legacy data into an empty database instead. Never create or delete that row by hand',
    },
  };
  // A new process: the stable Page view starts open.
  setPageWriteBoundaryMode(crowi, 'compatibility');
  await expect(bootAuthority()).rejects.toMatchObject(refusal);
  const step = ALL_BOOT_STEPS.find((candidate) => candidate.name === 'cutoverState');
  await expect(step?.run(crowi, { mode: 'cli' })).rejects.toMatchObject(refusal);
}

describe('fresh-install authority', () => {
  let configRows: Record<string, unknown>[];

  beforeAll(async () => {
    configRows = await db().collection('configs').find({ ns: 'crowi' }).toArray();
  });

  beforeEach(async () => {
    await makePristine();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await resetCutover(crowi);
  });

  afterAll(async () => {
    // Back to the legacy authority this file's Crowi booted under. The boot refuses leftover policy data without a row.
    await makePristine();
    if (configRows.length > 0)
      await db()
        .collection('configs')
        .insertMany(configRows as never);
    await createTestUser({ name: 'After', username: `fresh-install-after-${Date.now()}`, email: `fresh-install-after-${Date.now()}@example.com` });
    await bootAuthority();
    setPageWriteBoundaryMode(crowi, 'compatibility');
    await crowi.getConfigService().load();
  });

  it('starts an empty database under the model authority: every arm on and the cutover at model, born rather than cut over', async () => {
    expect(await establishFreshInstallAuthority(crowi)).toBe('born-model');
    const row = await rows().findOne({ _id: 'global' });
    expect(row?.arms).toEqual(ALL_ON);
    expect(row?.cutover).toMatchObject({ mode: 'model', version: 0, evidence: null });
    expect((row?.cutover as { changedAt: unknown }).changedAt).toBeInstanceOf(Date);

    // The row passes the validation every boot applies, and the boot steps read it as model.
    const read = await readActivationAndCutover(crowi);
    expect(read.arms).toEqual(ALL_ON);
    expect(read.cutover).toMatchObject({ mode: 'model', version: 0, evidence: null });
  });

  it.each([
    ['a user', () => db().collection('users').insertOne({ username: 'existing', email: 'existing@example.com' })],
    ['a live Page', () => db().collection('pages').insertOne({ path: '/existing', status: 'published' })],
    ['a trashed Page', () => db().collection('pages').insertOne({ path: '/trash/existing', status: 'deleted' })],
    ['an installed setting', () => db().collection('configs').insertOne({ ns: 'crowi', key: 'app:title', value: '"wiki"' })],
  ])('leaves a database holding %s without a row, so it boots legacy as before', async (_label, seed) => {
    await seed();
    expect(await establishFreshInstallAuthority(crowi)).toBe('not-pristine');
    expect(await rows().countDocuments({})).toBe(0);
    expect((await readActivationAndCutover(crowi)).cutover).toMatchObject({ mode: 'legacy', version: 0 });
  });

  it('never changes a row that already exists, whatever it holds', async () => {
    for (const existing of [
      { _id: 'global', arms: ALL_OFF },
      { _id: 'global', arms: { ...ALL_ON, 'model-authority': false }, cutover: { mode: 'compare', version: 1, changedAt: new Date(0), evidence: null } },
      { _id: 'global', arms: 'not-arms' },
    ]) {
      await db()
        .dropCollection(ACTIVATION)
        .catch(() => undefined);
      await rows().insertOne(existing as never);
      expect(await establishFreshInstallAuthority(crowi)).toBe('row-exists');
      expect(await rows().find({}).toArray()).toEqual([existing]);
    }
  });

  it.each([
    ['a closure check answers false', 'creation-protocol', () => jest.spyOn(ACTIVATION_CLOSURE_CHECKS, 'creation-protocol').mockResolvedValue(false)],
    [
      'a closure check throws',
      'recovery-repair-resumer',
      () => jest.spyOn(ACTIVATION_CLOSURE_CHECKS, 'recovery-repair-resumer').mockRejectedValue(new Error('secret')),
    ],
    [
      'the plugin inventory cannot be read',
      'plugin-inventory',
      () => jest.spyOn(FRESH_INSTALL_PLUGIN_INVENTORY, 'read').mockRejectedValue(new Error('secret')),
    ],
    [
      'a plugin declares Page access',
      'plugin-inventory',
      () => jest.spyOn(FRESH_INSTALL_PLUGIN_INVENTORY, 'read').mockResolvedValue([{ packageName: 'third-party-plugin', modelAccess: ['Page'] }]),
    ],
  ])('writes no row, so this boot reads legacy, and warns naming the prerequisite when %s', async (_label, prerequisite, arrange) => {
    arrange();
    const warnings = captureWarnings();
    expect(await establishFreshInstallAuthority(crowi)).toBe('legacy-not-ready');
    expect(await rows().countDocuments({})).toBe(0);
    expect(await readActivationAndCutover(crowi)).toMatchObject({ arms: ALL_OFF, cutover: { mode: 'legacy', version: 0 } });
    expect(warnings).toEqual([{ message: 'fresh install starts under the legacy authority: a prerequisite does not hold', data: { prerequisite } }]);
    expect(JSON.stringify(warnings)).not.toContain('secret');
    expect(JSON.stringify(warnings)).not.toContain('third-party-plugin');
  });

  it('starts under the model authority on the first ready boot after a boot that was not ready on the same empty database', async () => {
    const unready = jest.spyOn(FRESH_INSTALL_PLUGIN_INVENTORY, 'read').mockRejectedValue(new Error('transient'));
    captureWarnings();
    expect(await establishFreshInstallAuthority(crowi)).toBe('legacy-not-ready');
    unready.mockRestore();
    expect(await establishFreshInstallAuthority(crowi)).toBe('born-model');
    expect((await readActivationAndCutover(crowi)).cutover).toMatchObject({ mode: 'model', version: 0, evidence: null });
  });

  it('ends concurrent first boots with one row, the one the first of them inserted', async () => {
    const outcomes = await Promise.all(Array.from({ length: 6 }, () => establishFreshInstallAuthority(crowi)));
    for (const outcome of outcomes) expect(['born-model', 'row-exists']).toContain(outcome);
    expect(await rows().countDocuments({})).toBe(1);
    expect((await readActivationAndCutover(crowi)).cutover).toMatchObject({ mode: 'model', version: 0 });

    // A replica that judged its build not ready racing one that did: the not-ready one writes nothing, so the only row is the model one.
    await makePristine();
    const inventory = FRESH_INSTALL_PLUGIN_INVENTORY.read;
    let calls = 0;
    jest.spyOn(FRESH_INSTALL_PLUGIN_INVENTORY, 'read').mockImplementation(async (c) => (++calls % 2 === 0 ? Promise.reject(new Error('down')) : inventory(c)));
    captureWarnings();
    await Promise.all(Array.from({ length: 6 }, () => establishFreshInstallAuthority(crowi)));
    expect(await rows().countDocuments({})).toBe(1);
    expect((await readActivationAndCutover(crowi)).cutover).toMatchObject({ mode: 'model', version: 0 });
  });

  it('reads a model row at version 0 that carries evidence as corrupt: only the operator path records evidence', async () => {
    const evidence = {
      runId: 'a'.repeat(32),
      complete: false,
      frozenVersion: 0,
      source: { startedAt: new Date(), maxUpdatedAt: null, pageCount: 0, aclDigest: '' },
      target: { policyDigest: '', claimDigest: '' },
      index: null,
      afterIndexZero: false,
    };
    await rows().insertOne({ _id: 'global', arms: ALL_ON, cutover: { mode: 'model', version: 0, changedAt: new Date(), evidence } });
    await expect(readActivationAndCutover(crowi)).rejects.toMatchObject({ code: 'cutover-state-corrupt' });
  });

  it('treats every operator migration as already done on a born-model deployment, and refuses a rollback', async () => {
    await establishFreshInstallAuthority(crowi);
    const before = await rows().findOne({ _id: 'global' });
    for (const id of ALL_CUTOVER_MIGRATION_IDS) {
      expect({ id, result: await applyById(crowi, id) }).toEqual({ id, result: 'detected-clean' });
      expect({ id, again: await applyById(crowi, id) }).toEqual({ id, again: 'detected-clean' });
    }
    expect((await authorizationCutover.detect?.({ crowi } as never))?.summary).toBe('cutover model since installation: nothing to migrate');
    await expect(runCutoverRollback(crowi, { expectedVersion: 0 })).rejects.toMatchObject({
      code: 'cutover-order-invalid',
      detail: { reason: 'rollback-from-model' },
    });
    expect(await rows().findOne({ _id: 'global' })).toEqual(before);
  });

  it('refuses to boot a born-model deployment whose database holds a live Page without a policy pointer, as after restoring legacy data', async () => {
    await bootAuthority();
    // The operator restores a legacy dump after the first boot: its Pages carry a legacy grant and no pointer.
    const restored = await db().collection('pages').insertOne({ path: '/restored/private', status: 'published', redirectTo: null, grant: 4, grantedUsers: [] });
    const refused = bootAuthority();
    await expect(refused).rejects.toMatchObject({ code: 'cutover-unmigrated-data' });
    for (const mode of ['server', 'cli'] as const) {
      const step = ALL_BOOT_STEPS.find((candidate) => candidate.name === 'cutoverState');
      await expect(step?.run(crowi, { mode })).rejects.toMatchObject({ code: 'cutover-unmigrated-data' });
    }
    await db().collection('pages').deleteOne({ _id: restored.insertedId });
  });

  it('names the Page and lets only the access repair start when one Page of a running wiki lost its policy pointer', async () => {
    await bootAuthority();
    const damaged = await db()
      .collection('pages')
      .insertOne({ path: '/damaged', status: 'published', redirectTo: null, grant: 1, effectiveAccessPolicyId: null });
    const step = ALL_BOOT_STEPS.find((candidate) => candidate.name === 'cutoverState');
    for (const ctx of [{ mode: 'server' }, { mode: 'cli' }, { mode: 'server', accessRepair: true }] as const) {
      await expect(step?.run(crowi, ctx)).rejects.toMatchObject({
        code: 'cutover-unmigrated-data',
        detail: { ids: [damaged.insertedId.toHexString()], remedy: expect.stringContaining('crowi-admin access-repair') },
      });
    }
    await expect(step?.run(crowi, { mode: 'cli', accessRepair: true })).resolves.toBeUndefined();
    await db().collection('pages').deleteOne({ _id: damaged.insertedId });
  });

  it('refuses to boot when pages point to policies and the activation row is gone', async () => {
    await bootAuthority();
    const owner = await makeUser(crowi);
    const pageId = newId();
    const policy = await publishPolicy(crowi, [binding('user', owner._id, 'manage')], { kind: 'page', anchorPageId: pageId });
    await pageUnder(policy, { _id: pageId, path: '/kept-private', creator: owner._id });
    await rows().deleteMany({});

    await expectActivationRowMissing();
  });

  it('refuses to boot when only a page-scope policy remains without the activation row', async () => {
    // A user keeps the database from reading as a fresh install, which would create a model row first.
    const owner = await makeUser(crowi);
    await publishPolicy(crowi, [binding('user', owner._id, 'manage')]);

    await expectActivationRowMissing();
    expect(await rows().countDocuments({})).toBe(0);
  });

  it('born-model refusal names the corrected remedy', async () => {
    await bootAuthority();
    await db().collection('pages').insertOne({ path: '/restored/remedy', status: 'published', redirectTo: null, grant: 4, grantedUsers: [] });
    const error = await bootAuthority().then(
      () => null,
      (err: unknown) => err as { message: string; detail: { remedy: string } },
    );
    expect(error?.detail.remedy).toBe(
      'These live pages (at most 20 are listed) have no access policy. If this wiki was already in use, their permission data was damaged: keep every replica stopped and repair each page with `crowi-admin access-repair` (repoint-page), or restore its effectiveAccessPolicyId from a backup when that command refuses it, then start again. If legacy data was loaded into this wiki after it was installed, load that data into an empty database instead, start this release on it and apply the upgrade migrations. Deleting the authorizationactivationstates row is possible only when no page has ever been created on this wiki (trashed or deleted pages included); startup refuses it otherwise',
    );
    expect(error?.message).not.toContain('delete the authorizationactivationstates row, then apply');
  });

  it('carries the restored Pages over when no page was ever created on the wiki: delete the row, then apply the upgrade migrations', async () => {
    await bootAuthority();
    const owner = await createTestUser({ name: 'Owner', username: `fresh-restore-${Date.now()}`, email: `fresh-restore-${Date.now()}@example.com` });
    const restored = await db()
      .collection('pages')
      .insertOne({ path: '/restored/owned', status: 'published', redirectTo: null, grant: 4, creator: owner.user._id, grantedUsers: [owner.user._id] });
    await expect(bootAuthority()).rejects.toMatchObject({ code: 'cutover-unmigrated-data' });

    await rows().deleteMany({});
    // A new process: the stable Page view starts open, and the boot reads the absent row as legacy.
    setPageWriteBoundaryMode(crowi, 'compatibility');
    await bootAuthority();
    expect(getCutoverSnapshot(crowi).mode).toBe('legacy');
    for (const id of [
      'authorization-backfill',
      'authorization-compare',
      'authorization-freeze',
      'authorization-prepare-cutover',
      'authorization-enable-revision-staging',
      'authorization-enable-page-marker-producers',
      'authorization-enable-model-authority',
      'authorization-cutover',
    ]) {
      await applyById(crowi, id);
    }
    await bootAuthority();
    expect(getCutoverSnapshot(crowi).mode).toBe('model');
    expect((await db().collection('pages').findOne({ _id: restored.insertedId }))?.effectiveAccessPolicyId).toBeInstanceOf(Types.ObjectId);
  });

  it('boots a born-model deployment whose only Pages without a pointer are trashed, redirect stubs or unpublished creations', async () => {
    await bootAuthority();
    await db()
      .collection('pages')
      .insertMany([
        { path: '/trash/gone', status: 'deleted', redirectTo: null },
        { path: '/moved', status: 'published', redirectTo: '/elsewhere' },
        { path: '/creating', status: 'published', redirectTo: null, effectiveAccessPolicyId: null, creationReceipt: { state: 'prepared' } },
        { path: '/cancelled', status: 'published', redirectTo: null, effectiveAccessPolicyId: null, creationReceipt: { state: 'cancelled' } },
      ]);
    await expect(bootAuthority()).resolves.toBeUndefined();
  });

  it('boots a fresh install under the model authority, and the installer creates an admin and Pages that read correctly under it', async () => {
    await bootAuthority();
    expect(getActivationSnapshot(crowi).arms).toEqual(ALL_ON);
    expect(getCutoverSnapshot(crowi)).toMatchObject({ mode: 'model', version: 0 });
    expect(readRequestAuthority(crowi).mode).toBe('model');
    // The bootstrap rows the first model-authority request needs are already there.
    const root = await readPolicyByScope(crowi, { kind: 'root' });
    expect(root).not.toBeNull();

    expect((await request(app).get('/api/installer')).body).toEqual({ status: 'installer_required' });
    const created = await request(app)
      .post('/api/installer/createAdmin')
      .send({ registerForm: { name: 'First Admin', username: 'first-admin', email: 'first-admin@example.com', password: 'Password!1' } });
    expect(created.body).toEqual({ status: 'ok', message: 'Admin created successfully' });

    const admin = await crowi.model('User').findOne({ username: 'first-admin' });
    expect(admin?.admin).toBe(true);
    const adminToken = createJwtUtil(crowi).generateTokens(admin as never).accessToken;

    // The admin's home Page was created through the model path: it points at an access policy.
    const home = await db().collection('pages').findOne({ path: '/user/first-admin' });
    expect(home).not.toBeNull();
    expect(home?.effectiveAccessPolicyId).toBeInstanceOf(Types.ObjectId);
    const homeRead = await request(app)
      .get('/api/pages')
      .set(authHeaders(adminToken))
      .query({ page_id: String(home?._id) });
    expect(homeRead.status).toBe(200);
    expect(homeRead.body.page.path).toBe('/user/first-admin');

    const first = await request(app).post('/api/pages').set(authHeaders(adminToken)).send({ path: '/getting-started', body: '# Welcome' });
    expect(first.status).toBe(200);
    const firstRow = await db().collection('pages').findOne({ path: '/getting-started' });
    expect(firstRow?.effectiveAccessPolicyId).toBeInstanceOf(Types.ObjectId);

    // Under the root policy everyone can read it; a second user sees it too.
    const reader = await createTestUser({ name: 'Reader', username: 'fresh-reader', email: 'fresh-reader@example.com' });
    for (const token of [adminToken, reader.accessToken]) {
      const read = await request(app)
        .get('/api/pages')
        .set(authHeaders(token))
        .query({ page_id: String(firstRow?._id) });
      expect(read.status).toBe(200);
      expect(read.body.page.revision.body).toBe('# Welcome');
    }

    // Pages created under the model authority all carry a pointer: the next boot is not refused.
    await expect(bootAuthority()).resolves.toBeUndefined();
  });
});
