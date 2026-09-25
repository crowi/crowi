import mongoose from 'mongoose';
import { AuthorizationIndexError, ensureCollectionAndIndexes } from './authorization-model-support';
import { ensureRoleExternalKeyIndexes } from './role-external-key';
import { ensureRoleIndexes } from './role';
import { ensureRoleMembershipIndexes } from './role-membership';
import { ensurePageAccessPolicyIndexes } from './page-access-policy';
import { ensurePageAccessSnapshotManifestIndexes } from './page-access-snapshot-manifest';
import { ensurePageAccessGrantIndexes } from './page-access-grant';
import { ensurePageLinkClaimIndexes } from './page-link-claim';
import { ensureUserAuthorizationStateIndexes } from './user-authorization-state';
import { ensureAuthorizationOperationIndexes } from './authorization-operation';
import { ensurePageIndexes } from './page';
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
