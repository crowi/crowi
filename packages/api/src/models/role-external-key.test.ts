import mongoose from 'mongoose';
import { AuthorizationIndexError, ensureCollectionAndIndexes } from './authorization-model-support';
import {
  cleanupRoleExternalKeys,
  ensureRoleExternalKeyIndexes,
  findRoleExternalKey,
  readProviderMappings,
  readRoleExternalKeys,
  readRoleMappingProviders,
} from './role-external-key';
import {
  applyRoleExternalKeyWrite,
  readRoleExternalKeyWriteEvidence,
  releaseRoleExternalKeyReservation,
  reserveRoleExternalKeyWrite,
} from './role-external-key-write-state';
import { ensureRoleIndexes } from './role';
import { ensureRoleMembershipIndexes } from './role-membership';
import { ensurePageAccessPolicyIndexes } from './page-access-policy';
import { ensurePageAccessSnapshotManifestIndexes } from './page-access-snapshot-manifest';
import { ensurePageAccessGrantIndexes } from './page-access-grant';
import { ensurePageLinkClaimIndexes } from './page-link-claim';
import { ensureUserAuthorizationStateIndexes } from './user-authorization-state';
import { ensureAuthorizationOperationIndexes } from './authorization-operation';
import { ensurePageIndexes } from './page';
import { captureQueries, readPreferenceMode } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';

const NEW_SCHEMA_MODELS = [
  'Role',
  'RoleExternalKey',
  'RoleMembership',
  'PageAccessPolicy',
  'PageAccessSnapshotManifest',
  'PageAccessGrant',
  'PageLinkClaim',
  'UserAuthorizationState',
  'AuthorizationOperation',
] as const;

const sanctionedEnsures = [
  ensureRoleIndexes,
  ensureRoleExternalKeyIndexes,
  ensureRoleMembershipIndexes,
  ensurePageAccessPolicyIndexes,
  ensurePageAccessSnapshotManifestIndexes,
  ensurePageAccessGrantIndexes,
  ensurePageLinkClaimIndexes,
  ensureUserAuthorizationStateIndexes,
  ensureAuthorizationOperationIndexes,
  ensurePageIndexes,
];

describe('authorization collection bootstrap', () => {
  it('keeps autoIndex and autoCreate false on all new schemas and creates collections before sanctioned index catalogs', async () => {
    // Every new schema, and the Page schema, turns both automatic behaviors off at compile time.
    for (const name of [...NEW_SCHEMA_MODELS, 'Page']) {
      const options = mongoose.model(name).schema.options;
      expect({ name, autoIndex: options.autoIndex, autoCreate: options.autoCreate }).toEqual({ name, autoIndex: false, autoCreate: false });
    }

    // The boot step built each collection and its index catalog through the sanctioned ensure APIs.
    const db = mongoose.connection.db;
    if (!db) throw new Error('no db');
    const names = (await db.listCollections().toArray()).map((c) => c.name);
    for (const collection of [
      'roles',
      'roleexternalkeys',
      'rolememberships',
      'pageaccesspolicies',
      'pageaccesssnapshotmanifests',
      'pageaccessgrants',
      'pagelinkclaims',
      'userauthorizationstates',
      'authorizationoperations',
      'pages',
    ]) {
      expect(names).toContain(collection);
    }
    const external = await db.collection('roleexternalkeys').listIndexes().toArray();
    expect(external.find((i) => JSON.stringify(i.key) === JSON.stringify({ provider: 1, externalId: 1 }))?.unique).toBe(true);
    expect(external.find((i) => JSON.stringify(i.key) === JSON.stringify({ roleId: 1 }))).toBeDefined();

    // Ensuring again is idempotent and never fails on an already-built catalog.
    for (const ensure of sanctionedEnsures) await expect(ensure(crowi)).resolves.toBeUndefined();
  });

  it('treats create collection code forty eight as success and stops on other create errors or index conflicts eighty five and eighty six', async () => {
    const model = mongoose.model('RoleExternalKey');
    const codeError = (code: number) => Object.assign(new Error(`driver failure with secret detail ${code}`), { code });

    // Code 48 (namespace exists) means a concurrent booter created the collection: carry on.
    const namespaceExists = jest.spyOn(mongoose.Model, 'createCollection').mockRejectedValueOnce(codeError(48));
    await expect(ensureRoleExternalKeyIndexes(crowi)).resolves.toBeUndefined();
    namespaceExists.mockRestore();

    for (const code of [13, 26]) {
      const spy = jest.spyOn(mongoose.Model, 'createCollection').mockRejectedValueOnce(codeError(code));
      const error = await ensureRoleExternalKeyIndexes(crowi).catch((e: unknown) => e);
      spy.mockRestore();
      expect(error).toBeInstanceOf(AuthorizationIndexError);
      expect(error).toMatchObject({ code: 'create-collection-failed', mongoCode: code });
      expect((error as Error).message).not.toMatch(/secret detail/);
    }

    for (const code of [85, 86]) {
      const spy = jest.spyOn(mongoose.Model, 'createIndexes').mockRejectedValueOnce(codeError(code));
      const error = await ensureRoleExternalKeyIndexes(crowi).catch((e: unknown) => e);
      spy.mockRestore();
      expect(error).toMatchObject({ code: 'create-indexes-failed', mongoCode: code });
      expect((error as Error).message).toMatch(new RegExp(`mongoCode=${code}`));
      expect((error as Error).message).not.toMatch(/secret detail/);
    }
    expect(model.collection.name).toBe('roleexternalkeys');
  });

  it('reports an expected index that is missing or built with different options as a controlled failure', async () => {
    const model = mongoose.model('RoleExternalKey');
    const missing = await ensureCollectionAndIndexes('test', model as never, [{ key: { neverBuilt: 1 } }]).catch((e: unknown) => e);
    expect(missing).toMatchObject({ code: 'index-missing', indexes: ['neverBuilt_1'] });
    const optionMismatch = await ensureCollectionAndIndexes('test', model as never, [{ key: { roleId: 1 }, unique: true }]).catch((e: unknown) => e);
    expect(optionMismatch).toMatchObject({ code: 'index-option-mismatch' });
    // An index outside the expected list is tolerated and left in place.
    await model.collection.createIndex({ stray: 1 });
    await expect(ensureRoleExternalKeyIndexes(crowi)).resolves.toBeUndefined();
    expect((await model.collection.listIndexes().toArray()).some((i) => i.name === 'stray_1')).toBe(true);
    await model.collection.dropIndex('stray_1');
  });
});

describe('RoleExternalKey admin reads and the private pair evidence', () => {
  const keys = () => mongoose.connection.collection('roleexternalkeys');
  const states = () => mongoose.connection.collection('roleexternalkeywritestates');
  const pair = (externalId: string) => ({ provider: 'okta', externalId });

  afterEach(async () => {
    await keys().deleteMany({});
    await states().deleteMany({});
  });

  it('reads the label of a mapping, with null for a row that has none', async () => {
    const roleId = new mongoose.Types.ObjectId();
    await keys().insertMany([
      { provider: 'okta', externalId: 'labelled', roleId, label: 'Editors', createdAt: new Date() },
      { provider: 'okta', externalId: 'bare', roleId, createdAt: new Date() },
    ]);
    expect((await readRoleExternalKeys(crowi, { roleId })).items.map((e) => [e.externalId, e.label]).sort()).toEqual([
      ['bare', null],
      ['labelled', 'Editors'],
    ]);
    expect(await findRoleExternalKey(crowi, pair('labelled'))).toMatchObject({ label: 'Editors' });
    expect(await findRoleExternalKey(crowi, pair('bare'))).toMatchObject({ label: null });
  });

  it('reads every mapping of a provider in externalId order across batches, and throws rather than return part of more than 5000', async () => {
    const roleId = new mongoose.Types.ObjectId();
    const rows = (from: number, to: number) =>
      Array.from({ length: to - from }, (_, i) => ({ provider: 'bulk', externalId: `g-${String(from + i).padStart(5, '0')}`, roleId, createdAt: new Date() }));
    await keys().insertMany([...rows(0, 1001), { provider: 'okta', externalId: 'other-provider', roleId, createdAt: new Date() }]);

    const mappings = await readProviderMappings(crowi, 'bulk');
    expect(mappings.map((m) => m.externalId)).toEqual(rows(0, 1001).map((r) => r.externalId));
    expect(mappings[0].roleId).toEqual(roleId);

    await keys().insertMany(rows(1001, 5000));
    expect(await readProviderMappings(crowi, 'bulk')).toHaveLength(5000);
    await keys().insertMany(rows(5000, 5001));
    await expect(readProviderMappings(crowi, 'bulk')).rejects.toThrow('too many mappings');
  });

  it('reads the set of providers mapped to each Role, over more Roles than one query names', async () => {
    const roleIds = Array.from({ length: 300 }, () => new mongoose.Types.ObjectId());
    const [first, last] = [roleIds[0], roleIds[299]];
    await keys().insertMany([
      { provider: 'okta', externalId: 'a', roleId: first, createdAt: new Date() },
      { provider: 'okta', externalId: 'b', roleId: first, createdAt: new Date() },
      { provider: 'discord', externalId: 'c', roleId: first, createdAt: new Date() },
      { provider: 'okta', externalId: 'd', roleId: last, createdAt: new Date() },
    ]);
    const providers = await readRoleMappingProviders(crowi, roleIds);
    expect([...providers.keys()].sort()).toEqual([first.toHexString(), last.toHexString()].sort());
    expect([...(providers.get(first.toHexString()) ?? [])].sort()).toEqual(['discord', 'okta']);
    expect([...(providers.get(last.toHexString()) ?? [])]).toEqual(['okta']);
  });

  it('D-2b の primary read / compound index / exclusive paging / pair lookup、物理 unset 後の消失、他 Role・inactive の対応先、private receipt の非露出', async () => {
    const roleId = new mongoose.Types.ObjectId();
    const otherRole = new mongoose.Types.ObjectId();
    const indexes = await keys().listIndexes().toArray();
    expect(indexes.find((i) => JSON.stringify(i.key) === JSON.stringify({ roleId: 1, _id: 1 }))).toBeDefined();

    const ids = Array.from({ length: 5 }, () => new mongoose.Types.ObjectId()).sort((a, b) => (a.toHexString() < b.toHexString() ? -1 : 1));
    await keys().insertMany(ids.map((_id, i) => ({ _id, provider: 'okta', externalId: `g-${i}`, roleId, createdAt: new Date() })));
    await keys().insertOne({ provider: 'okta', externalId: 'elsewhere', roleId: otherRole, createdAt: new Date() });

    const recorded = captureQueries();
    const first = await readRoleExternalKeys(crowi, { roleId, limit: 2 });
    recorded.restore();
    for (const record of recorded.records) expect(readPreferenceMode(record)).toBe('primary');
    expect(first.items.map((e) => e.id.toHexString())).toEqual(ids.slice(0, 2).map((id) => id.toHexString()));
    expect(first.next?.toHexString()).toBe(ids[1].toHexString());
    const second = await readRoleExternalKeys(crowi, { roleId, after: first.next as mongoose.Types.ObjectId, limit: 2 });
    expect(second.items.map((e) => e.externalId)).toEqual(['g-2', 'g-3']);
    const last = await readRoleExternalKeys(crowi, { roleId, after: second.next as mongoose.Types.ObjectId, limit: 2 });
    expect(last).toMatchObject({ next: null });
    expect(last.items.map((e) => e.externalId)).toEqual(['g-4']);
    await expect(readRoleExternalKeys(crowi, { roleId, limit: 201 })).rejects.toThrow();

    // A pair lookup names whichever Role holds it, whatever that Role's status.
    expect(await findRoleExternalKey(crowi, pair('elsewhere'))).toMatchObject({ roleId: otherRole });
    expect(await findRoleExternalKey(crowi, pair('nobody'))).toBeNull();

    // Entries are plain values: no Document methods, nothing of the private evidence.
    const [entry] = first.items;
    expect(Object.keys(entry).sort()).toEqual(['createdAt', 'externalId', 'id', 'label', 'provider', 'roleId']);
    expect(Object.isFrozen(entry)).toBe(true);

    // A write through the private owner leaves the evidence out of every read; an unset removes the row itself.
    const operationId = new mongoose.Types.ObjectId();
    expect(await reserveRoleExternalKeyWrite(crowi, { operationId, roleId, pair: pair('g-0'), action: 'external-key.unset' })).toBe('reserved');
    expect(await applyRoleExternalKeyWrite(crowi, { operationId, roleId, pair: pair('g-0'), action: 'external-key.unset' })).toMatchObject({ kind: 'applied' });
    expect(await findRoleExternalKey(crowi, pair('g-0'))).toBeNull();
    expect(await keys().countDocuments({ externalId: 'g-0' })).toBe(0);
    expect(Object.keys((await readRoleExternalKeys(crowi, { roleId })).items[0]).sort()).toEqual([
      'createdAt',
      'externalId',
      'id',
      'label',
      'provider',
      'roleId',
    ]);

    // The cleanup of a deleted Role removes its mappings only.
    expect(await cleanupRoleExternalKeys(crowi, roleId)).toEqual({ removed: 4 });
    expect(await findRoleExternalKey(crowi, pair('elsewhere'))).not.toBeNull();
  });

  it('D-2a の private pair 証拠、物理 unset、同じ ID の replay、foreign な同値 / 不在の拒否、raw writer の削除で証拠が失われないこと、issuing crash は未確定', async () => {
    const roleId = new mongoose.Types.ObjectId();
    const otherRole = new mongoose.Types.ObjectId();
    const setOp = new mongoose.Types.ObjectId();

    // A set inserts its pre-chosen row id into the absent pair, and stores its own receipt.
    expect(await reserveRoleExternalKeyWrite(crowi, { operationId: setOp, roleId, pair: pair('p'), action: 'external-key.set' })).toBe('reserved');
    const reserved = await states().findOne({ externalId: 'p' });
    const set = await applyRoleExternalKeyWrite(crowi, { operationId: setOp, roleId, pair: pair('p'), action: 'external-key.set' });
    expect(set).toEqual({ kind: 'applied', result: { provider: 'okta', externalId: 'p', roleId: roleId.toHexString(), present: true, label: null } });
    expect((await keys().findOne({ externalId: 'p' }))?._id).toEqual(reserved?.newRowId);
    // Running it again replays the stored result and issues nothing.
    expect(await applyRoleExternalKeyWrite(crowi, { operationId: setOp, roleId, pair: pair('p'), action: 'external-key.set' })).toEqual(set);
    expect(await keys().countDocuments({ externalId: 'p' })).toBe(1);
    expect(await readRoleExternalKeyWriteEvidence(crowi, { pair: pair('p'), operationId: setOp })).toEqual({
      kind: 'applied',
      result: set.kind === 'applied' ? set.result : null,
    });
    expect(await readRoleExternalKeyWriteEvidence(crowi, { pair: pair('p'), operationId: new mongoose.Types.ObjectId() })).toEqual({ kind: 'foreign' });

    // A raw writer removing the mapping does not erase the evidence of what this operation did.
    await keys().deleteOne({ externalId: 'p' });
    expect(await readRoleExternalKeyWriteEvidence(crowi, { pair: pair('p'), operationId: setOp })).toMatchObject({ kind: 'applied' });

    // While the setter's operation is not known to be finished, nobody else may reserve the pair.
    const next = new mongoose.Types.ObjectId();
    expect(await reserveRoleExternalKeyWrite(crowi, { operationId: next, roleId, pair: pair('p'), action: 'external-key.set' })).toBe('busy');
    await mongoose.connection.collection('authorizationoperations').insertOne({
      _id: setOp,
      kind: 'role-write',
      state: 'succeeded',
      actorKey: 'a',
      command: 'c',
      idempotencyKey: setOp.toHexString(),
      requestFingerprint: 'f'.repeat(64),
      intent: {},
    });
    expect(await reserveRoleExternalKeyWrite(crowi, { operationId: next, roleId, pair: pair('p'), action: 'external-key.set' })).toBe('reserved');

    // The same mapping already present for this Role is stale, not this operation's success; another Role's is taken.
    await keys().insertOne({ provider: 'okta', externalId: 'p', roleId, createdAt: new Date() });
    expect(await applyRoleExternalKeyWrite(crowi, { operationId: next, roleId, pair: pair('p'), action: 'external-key.set' })).toEqual({ kind: 'stale' });
    expect(await readRoleExternalKeyWriteEvidence(crowi, { pair: pair('p'), operationId: next })).toEqual({ kind: 'not-applied', code: 'external-key-stale' });
    const taker = new mongoose.Types.ObjectId();
    await keys().insertOne({ provider: 'okta', externalId: 'q', roleId: otherRole, createdAt: new Date() });
    expect(await reserveRoleExternalKeyWrite(crowi, { operationId: taker, roleId, pair: pair('q'), action: 'external-key.set' })).toBe('reserved');
    expect(await applyRoleExternalKeyWrite(crowi, { operationId: taker, roleId, pair: pair('q'), action: 'external-key.set' })).toEqual({ kind: 'taken' });
    // An unset of a mapping that is already gone is stale too.
    const unsetOp = new mongoose.Types.ObjectId();
    expect(await reserveRoleExternalKeyWrite(crowi, { operationId: unsetOp, roleId, pair: pair('gone'), action: 'external-key.unset' })).toBe('reserved');
    expect(await applyRoleExternalKeyWrite(crowi, { operationId: unsetOp, roleId, pair: pair('gone'), action: 'external-key.unset' })).toEqual({
      kind: 'stale',
    });

    // A command fixed as issuing whose outcome was never stored is uncertain: nothing is issued again.
    const crashed = new mongoose.Types.ObjectId();
    expect(await reserveRoleExternalKeyWrite(crowi, { operationId: crashed, roleId, pair: pair('crash'), action: 'external-key.set' })).toBe('reserved');
    await states().updateOne({ externalId: 'crash' }, { $set: { phase: 'issuing' } });
    const insert = jest.spyOn(crowi.model('RoleExternalKey').collection, 'insertOne');
    expect(await applyRoleExternalKeyWrite(crowi, { operationId: crashed, roleId, pair: pair('crash'), action: 'external-key.set' })).toEqual({
      kind: 'uncertain',
    });
    expect(await readRoleExternalKeyWriteEvidence(crowi, { pair: pair('crash'), operationId: crashed })).toEqual({ kind: 'issuing' });
    expect(insert).not.toHaveBeenCalled();
    insert.mockRestore();
    // A reservation that never issued is released by its owner only.
    const unused = new mongoose.Types.ObjectId();
    expect(await reserveRoleExternalKeyWrite(crowi, { operationId: unused, roleId, pair: pair('unused'), action: 'external-key.set' })).toBe('reserved');
    expect(await releaseRoleExternalKeyReservation(crowi, { operationId: new mongoose.Types.ObjectId(), pair: pair('unused') })).toBe('not-held');
    expect(await releaseRoleExternalKeyReservation(crowi, { operationId: unused, pair: pair('unused') })).toBe('released');
    await mongoose.connection.collection('authorizationoperations').deleteMany({});
  });
});
