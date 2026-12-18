import type { CrowiPlugin, PluginContext } from '@crowi/plugin-api';
import { AUTHORIZATION_MODEL_NAMES } from './authorization-models';
import { CREDENTIAL_VAULT_MODEL_NAMES } from './credential-vault-models';
import { createPluginContext, type PluginLookup } from './plugin-context';

/**
 * Minimal fake `Crowi` — only `model()` (keyed off the `models` map
 * passed in) is exercised by the tests below. Matches the `makeFakeCrowi(): any`
 * precedent in `plugin-manager.test.ts`.
 */
function makeFakeCrowi(models: Record<string, unknown> = {}): any {
  return {
    getConfig: () => ({ crowi: {} }),
    getConfigService: () => ({ saveConfigValue: jest.fn() }),
    getBaseUrl: () => null,
    model: (name: string) => models[name],
  };
}

function stubPlugin(overrides: Partial<CrowiPlugin> & Pick<CrowiPlugin, 'name'>): CrowiPlugin {
  return {
    version: '0.0.0',
    ...overrides,
  } as CrowiPlugin;
}

const noopLookup: PluginLookup = {
  getLoadedPlugin: () => undefined,
  getOrCreateStateCell: (_pluginName, initial) => {
    let current = initial;
    return {
      get: () => current,
      withValue: async (fn) => fn(current),
      set: (next) => {
        current = next;
      },
    };
  },
};

describe('createPluginContext — ctx.model() gated by plugin.modelAccess (feature-plugin-capability-scoping)', () => {
  it("throws \"did not declare it in 'modelAccess'\" when the requested model isn't declared", () => {
    const plugin = stubPlugin({ name: '@crowi/plugin-under-test', modelAccess: ['Page'] });
    const ctx = createPluginContext(plugin, makeFakeCrowi(), noopLookup);

    expect(() => ctx.model('User')).toThrow("Plugin '@crowi/plugin-under-test' called model('User') but did not declare it in 'modelAccess'.");
  });

  it('throws for any model name when the plugin declares no modelAccess at all', () => {
    const plugin = stubPlugin({ name: '@crowi/plugin-no-declare' });
    const ctx = createPluginContext(plugin, makeFakeCrowi(), noopLookup);

    expect(() => ctx.model('Page')).toThrow("Plugin '@crowi/plugin-no-declare' called model('Page') but did not declare it in 'modelAccess'.");
  });

  it('returns the underlying model with full access once it is declared in modelAccess', () => {
    const PageModel = { find: jest.fn(), updateOne: jest.fn() };
    const plugin = stubPlugin({ name: '@crowi/plugin-with-access', modelAccess: ['Page'] });
    const ctx = createPluginContext(plugin, makeFakeCrowi({ Page: PageModel }), noopLookup);

    expect(ctx.model('Page')).toBe(PageModel);
  });

  it('only grants the declared subset — a second, undeclared model still throws', () => {
    const PageModel = {};
    const UserModel = {};
    const plugin = stubPlugin({ name: '@crowi/plugin-partial-access', modelAccess: ['Page'] });
    const ctx = createPluginContext(plugin, makeFakeCrowi({ Page: PageModel, User: UserModel }), noopLookup);

    expect(ctx.model('Page')).toBe(PageModel);
    expect(() => ctx.model('User')).toThrow("did not declare it in 'modelAccess'");
  });
});

describe('createPluginContext — ctx.model() credential-vault deny-list call-time gate (feature-plugin-capability-hardening)', () => {
  it.each([
    ...CREDENTIAL_VAULT_MODEL_NAMES,
  ])("throws for '%s' even when the plugin declares it in modelAccess (defense-in-depth against a bypassed boot check)", (deniedModel) => {
    const plugin = stubPlugin({ name: '@crowi/plugin-vault-grab', modelAccess: [deniedModel] });
    const ctx = createPluginContext(plugin, makeFakeCrowi({ [deniedModel]: {} }), noopLookup);

    expect(() => ctx.model(deniedModel)).toThrow('credential-bearing core models cannot be granted to plugins');
  });

  it('does not affect access to a non-denied model declared in modelAccess', () => {
    const PageModel = { find: jest.fn() };
    const plugin = stubPlugin({ name: '@crowi/plugin-vault-safe', modelAccess: ['Page'] });
    const ctx = createPluginContext(plugin, makeFakeCrowi({ Page: PageModel }), noopLookup);

    expect(ctx.model('Page')).toBe(PageModel);
  });
});

describe('createPluginContext — ctx.model() authorization model deny (RFC-0026)', () => {
  // Accidental-use prevention for plugin authors, NOT isolation: code running in the same process can still reach
  // Mongoose's global registry directly. The denial only makes the sanctioned path the only one `ctx.model()` offers.
  const authorityModels = [
    'Role',
    'RoleMembership',
    'PageAccessPolicy',
    'PageAccessSnapshotManifest',
    'PageAccessGrant',
    'PageLinkClaim',
    'UserAuthorizationState',
    'AuthorizationOperation',
    'AuthorizationAuditEvent',
    'RoleExternalKeyWriteState',
  ];

  it('keeps the accidental use denial for every authority model declared in modelAccess without treating it as in process plugin isolation', () => {
    expect([...AUTHORIZATION_MODEL_NAMES].sort()).toEqual([...authorityModels].sort());
    for (const name of authorityModels) {
      const modelSpy = jest.fn(() => ({ find: jest.fn() }));
      const crowi = makeFakeCrowi();
      crowi.model = modelSpy;
      const plugin = stubPlugin({ name: '@crowi/plugin-authz-grab', modelAccess: [name] });
      const ctx = createPluginContext(plugin, crowi, noopLookup);

      expect(() => ctx.model(name)).toThrow('authorization models cannot be granted to plugins');
      // The denial comes before the underlying registry is ever consulted.
      expect(modelSpy).not.toHaveBeenCalled();
    }
  });

  it('D-2 / D-2a の modelAccess 宣言付き private model 取得拒否、registry lookup 0回、RoleExternalKey は取得可', () => {
    // The audit trail and the external-key write evidence are refused like the authority models, before the registry is consulted.
    for (const name of ['AuthorizationAuditEvent', 'RoleExternalKeyWriteState']) {
      const modelSpy = jest.fn(() => ({ find: jest.fn() }));
      const crowi = makeFakeCrowi();
      crowi.model = modelSpy;
      const ctx = createPluginContext(stubPlugin({ name: '@crowi/plugin-private-grab', modelAccess: [name] }), crowi, noopLookup);
      expect(() => ctx.model(name)).toThrow('authorization models cannot be granted to plugins');
      expect(modelSpy).not.toHaveBeenCalled();
    }
    const RoleExternalKey = { find: jest.fn() };
    const ctx = createPluginContext(
      stubPlugin({ name: '@crowi/plugin-mapping', modelAccess: ['RoleExternalKey'] }),
      makeFakeCrowi({ RoleExternalKey }),
      noopLookup,
    );
    expect(ctx.model('RoleExternalKey')).toBe(RoleExternalKey);
  });

  it('keeps ordinary models, including the non-authoritative RoleExternalKey, grantable through modelAccess', () => {
    const RoleExternalKey = { find: jest.fn() };
    const Page = { find: jest.fn() };
    const plugin = stubPlugin({ name: '@crowi/plugin-ordinary', modelAccess: ['Page', 'RoleExternalKey'] });
    const ctx = createPluginContext(plugin, makeFakeCrowi({ Page, RoleExternalKey }), noopLookup);
    expect(ctx.model('Page')).toBe(Page);
    expect(ctx.model('RoleExternalKey')).toBe(RoleExternalKey);
    // An undeclared authority model reports the authorization denial, not the generic missing-declaration error.
    const undeclared = createPluginContext(stubPlugin({ name: '@crowi/plugin-undeclared' }), makeFakeCrowi(), noopLookup);
    expect(() => undeclared.model('Role')).toThrow('authorization models cannot be granted to plugins');
  });
});

describe('createPluginContext — ctx.dependencyConfig() opt-in gate (feature-plugin-capability-hardening)', () => {
  it('throws when the caller did not list the dependency in requires (existing contract preserved)', () => {
    const plugin = stubPlugin({ name: '@crowi/plugin-caller' });
    const ctx = createPluginContext(plugin, makeFakeCrowi(), noopLookup);

    expect(() => ctx.dependencyConfig('@crowi/plugin-aws')).toThrow(
      "Plugin '@crowi/plugin-caller' tried to read dependency config of '@crowi/plugin-aws', but did not list it in 'requires'.",
    );
  });

  it('throws when the dependency is listed in requires but did not opt in with exposesConfigToDependents', () => {
    const dep = stubPlugin({
      name: '@crowi/plugin-quiet',
      configSchema: { safeParse: () => ({ success: true, data: {} }) } as unknown as CrowiPlugin['configSchema'],
    });
    const plugin = stubPlugin({ name: '@crowi/plugin-caller', requires: ['@crowi/plugin-quiet'] });
    const lookup: PluginLookup = { ...noopLookup, getLoadedPlugin: (name) => (name === dep.name ? dep : undefined) };
    const ctx = createPluginContext(plugin, makeFakeCrowi(), lookup);

    expect(() => ctx.dependencyConfig('@crowi/plugin-quiet')).toThrow(
      "Plugin '@crowi/plugin-caller' tried to read dependency config of '@crowi/plugin-quiet', but the dependency did not declare 'exposesConfigToDependents'.",
    );
  });

  it('throws when the dependency sets exposesConfigToDependents to a truthy non-boolean value (strict === true gate, not truthiness)', () => {
    const dep = stubPlugin({
      name: '@crowi/plugin-loose',
      // Cast past the `boolean` type to simulate a misconfigured / JS
      // plugin export — the runtime gate must not be fooled by a
      // truthy-but-not-`true` value (feature-plugin-capability-hardening).
      exposesConfigToDependents: 'yes' as unknown as boolean,
      configSchema: { safeParse: () => ({ success: true, data: {} }) } as unknown as CrowiPlugin['configSchema'],
    });
    const plugin = stubPlugin({ name: '@crowi/plugin-caller', requires: ['@crowi/plugin-loose'] });
    const lookup: PluginLookup = { ...noopLookup, getLoadedPlugin: (name) => (name === dep.name ? dep : undefined) };
    const ctx = createPluginContext(plugin, makeFakeCrowi(), lookup);

    expect(() => ctx.dependencyConfig('@crowi/plugin-loose')).toThrow(
      "Plugin '@crowi/plugin-caller' tried to read dependency config of '@crowi/plugin-loose', but the dependency did not declare 'exposesConfigToDependents'.",
    );
  });

  it('returns the parsed (decrypted) config when the dependency opted in with exposesConfigToDependents: true', () => {
    const dep = stubPlugin({
      name: '@crowi/plugin-generous',
      exposesConfigToDependents: true,
      configSchema: { safeParse: (ns: unknown) => ({ success: true, data: ns }) } as unknown as CrowiPlugin['configSchema'],
    });
    const plugin = stubPlugin({ name: '@crowi/plugin-caller', requires: ['@crowi/plugin-generous'] });
    const lookup: PluginLookup = { ...noopLookup, getLoadedPlugin: (name) => (name === dep.name ? dep : undefined) };
    const crowi = makeFakeCrowi();
    crowi.getConfig = () => ({ crowi: { 'plugin:@crowi/plugin-generous:secretAccessKey': 'decrypted-value' } });
    const ctx = createPluginContext(plugin, crowi, lookup);

    expect(ctx.dependencyConfig<{ secretAccessKey: string }>('@crowi/plugin-generous')).toEqual({ secretAccessKey: 'decrypted-value' });
  });

  it('regression: the real @crowi/plugin-aws declares exposesConfigToDependents, so a storage/mail-style dependent can still read its config', async () => {
    const awsPlugin = (await import('@crowi/plugin-aws')).default;
    expect(awsPlugin.exposesConfigToDependents).toBe(true);

    const dependent = stubPlugin({ name: '@crowi/plugin-storage-aws-s3-like', requires: [awsPlugin.name] });
    const lookup: PluginLookup = { ...noopLookup, getLoadedPlugin: (name) => (name === awsPlugin.name ? awsPlugin : undefined) };
    const crowi = makeFakeCrowi();
    crowi.getConfig = () => ({
      crowi: {
        'plugin:@crowi/plugin-aws:region': 'ap-northeast-1',
        'plugin:@crowi/plugin-aws:accessKeyId': 'AKIAEXAMPLE',
        'plugin:@crowi/plugin-aws:secretAccessKey': 'decrypted-secret',
      },
    });
    const ctx = createPluginContext(dependent, crowi, lookup);

    expect(ctx.dependencyConfig('@crowi/plugin-aws')).toMatchObject({
      region: 'ap-northeast-1',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'decrypted-secret',
    });
  });
});

describe('createPluginContext — ctx.crypto removal regression (feature-plugin-capability-scoping)', () => {
  it('does not expose a crypto field on the returned PluginContext instance', () => {
    const plugin = stubPlugin({ name: '@crowi/plugin-no-crypto' });
    const ctx: PluginContext = createPluginContext(plugin, makeFakeCrowi(), noopLookup);

    // Runtime check: the object literal `createPluginContext()` builds no
    // longer includes a `crypto` key at all (not merely `undefined`).
    // The type-level half of this regression (no `crypto: PluginCrypto`
    // field on `PluginContext`, no `PluginCrypto` export from
    // `@crowi/plugin-api`) is enforced structurally: `ctx` above is typed
    // as `PluginContext`, and `createPluginContext`'s `return { ... }` is
    // excess-property-checked against that same interface by
    // `pnpm --filter @crowi/api type-check` — a stray `crypto` field in
    // the object literal would fail that check.
    expect(Object.hasOwn(ctx, 'crypto')).toBe(false);
  });
});

describe('createPluginContext — Page metadata under the plugin namespace (RFC-0026 mutation leaf)', () => {
  describe('W-3 のnpm名中のdot/dollar/slash、namespace分離、get/set/remove永続化、profile外field拒否', () => {
    it('keeps one opaque field per plugin whatever its package name, persists get/set/remove, and refuses anything outside the namespace', async () => {
      const { crowi } = await import('src/test/setup');
      const mongoose = (await import('mongoose')).default;
      const { setPagePluginMetadata } = await import('src/service/page-access/plugin-page-metadata');
      const { PageWriteBoundaryError } = await import('src/models/page-write-site');
      const pages = mongoose.connection.collection('pages');
      const pageId = new mongoose.Types.ObjectId();
      await pages.insertOne({ _id: pageId, path: `/plugin-metadata-${pageId}`, grant: 2, grantedUsers: [], status: 'published', redirectTo: null });

      const tricky = createPluginContext(stubPlugin({ name: '@vendor/plugin.with$odd/name' }), crowi, noopLookup);
      const plain = createPluginContext(stubPlugin({ name: '@vendor/plugin' }), crowi, noopLookup);
      await tricky.pageMetadata.set(String(pageId), { a: 1 });
      await plain.pageMetadata.set(String(pageId), 'plain');
      expect(await tricky.pageMetadata.get(String(pageId))).toEqual({ a: 1 });
      expect(await plain.pageMetadata.get(String(pageId))).toBe('plain');

      // Each plugin owns one top-level key under `metadata`; no dot, `$` or slash of the name became a path or an operator.
      const row = await pages.findOne({ _id: pageId });
      const keys = Object.keys(row?.metadata ?? {});
      expect(keys.sort()).toEqual(
        [Buffer.from('@vendor/plugin.with$odd/name', 'utf8').toString('base64url'), Buffer.from('@vendor/plugin', 'utf8').toString('base64url')].sort(),
      );
      for (const key of keys) expect(key).toMatch(/^[A-Za-z0-9_-]+$/);
      // Nothing outside the namespace moved.
      expect(row).toMatchObject({ grant: 2, grantedUsers: [], status: 'published' });

      await tricky.pageMetadata.remove(String(pageId));
      expect(await tricky.pageMetadata.get(String(pageId))).toBeNull();
      expect(await plain.pageMetadata.get(String(pageId))).toBe('plain');

      // A namespace that was not minted for a loaded plugin, or a malformed Page id, never reaches a query.
      await expect(setPagePluginMetadata(crowi, String(pageId), {} as never, 'x')).rejects.toBeInstanceOf(PageWriteBoundaryError);
      await expect(plain.pageMetadata.set('not-an-id', 'x')).rejects.toBeInstanceOf(PageWriteBoundaryError);
      await pages.deleteOne({ _id: pageId });
    });
  });
});

describe('isReadableByEveryoneがlegacyはPUBLIC/live、modelはeveryone READ、OWNERのままeveryone READ付与でtrue、PUBLICのままREAD拒否でfalse、marker/pointer:nullはfalse', () => {
  /* eslint-disable @typescript-eslint/no-require-imports */
  const setup = require('src/test/setup') as typeof import('src/test/setup');
  const fixtures = require('src/test/authorization-fixtures') as typeof import('src/test/authorization-fixtures');
  const evaluator = require('src/service/page-authorization-evaluator') as typeof import('src/service/page-authorization-evaluator');
  const reconcile = require('src/service/page-access/cutover-reconcile') as typeof import('src/service/page-access/cutover-reconcile');
  const policies = require('src/models/page-access-policy') as typeof import('src/models/page-access-policy');
  const { Types } = require('mongoose') as typeof import('mongoose');
  /* eslint-enable @typescript-eslint/no-require-imports */
  const PREFIX = '/ac32-everyone';
  const plugin = stubPlugin({ name: '@crowi/plugin-slack' });

  afterEach(async () => {
    evaluator.setRequestAuthorityForTests(setup.crowi, null);
    await fixtures.collectionOf('pages').deleteMany({ path: { $regex: `^${PREFIX}` } });
    await fixtures.resetNonRootPolicies();
  });

  it('answers by the legacy grant under legacy authority and by the everyone READ binding of the policy under the model', async () => {
    const crowi = setup.crowi;
    const ctx = createPluginContext(plugin, crowi, noopLookup);
    const creator = await fixtures.makeUser(crowi);
    const everyone = new Types.ObjectId(await reconcile.readEveryoneHex(crowi));
    const root = await policies.readPolicyByScope(crowi, { kind: 'root' });
    const anchored = async (label: string, grant: number, bindings: ReturnType<typeof fixtures.binding>[]) => {
      const id = fixtures.newId();
      const head = await fixtures.publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: id });
      return fixtures.insertRawPage({
        _id: id,
        path: `${PREFIX}/${label}`,
        grant,
        creator: creator._id,
        status: 'published',
        redirectTo: null,
        effectiveAccessPolicyId: head._id,
      });
    };
    const ownerShared = await anchored('public-closed/owner-shared', 4, [
      fixtures.binding('role', everyone, 'read'),
      fixtures.binding('user', creator._id, 'manage'),
    ]);
    const publicClosed = await anchored('public-closed', 1, [fixtures.binding('user', creator._id, 'manage')]);
    const excluded = await fixtures.makeUser(crowi);
    // An exact user binding overrides the user's Roles, so `none` for one user means not everyone may read.
    const everyoneButOne = await anchored('everyone-but-one', 1, [
      fixtures.binding('role', everyone, 'read'),
      fixtures.binding('user', creator._id, 'manage'),
      fixtures.binding('user', excluded._id, 'none'),
    ]);
    const publicRoot = await fixtures.insertRawPage({
      path: `${PREFIX}/root`,
      grant: 1,
      status: 'published',
      redirectTo: null,
      effectiveAccessPolicyId: root?._id,
    });
    const marked = await fixtures.insertRawPage({
      path: `${PREFIX}/marked`,
      grant: 1,
      status: 'published',
      redirectTo: null,
      effectiveAccessPolicyId: root?._id,
      accessPolicyTransition: { operationId: fixtures.newId() },
    });
    // Rows written before `status` existed carry no such field; the draft and renaming rows share the same policy.
    const unsetStatus = await fixtures.insertRawPage({ path: `${PREFIX}/unset-status`, grant: 1, redirectTo: null, effectiveAccessPolicyId: root?._id });
    const draft = await fixtures.insertRawPage({ path: `${PREFIX}/draft`, grant: 1, status: 'draft', redirectTo: null, effectiveAccessPolicyId: root?._id });
    const renaming = await fixtures.insertRawPage({
      path: `${PREFIX}/renaming`,
      grant: 1,
      status: 'renaming',
      redirectTo: null,
      effectiveAccessPolicyId: root?._id,
    });
    const unpointed = await fixtures.insertRawPage({ path: `${PREFIX}/unpointed`, grant: 1, status: 'published', redirectTo: null });
    const trashed = await fixtures.insertRawPage({
      path: `/trash${PREFIX}/t`,
      grant: 1,
      status: 'deleted',
      redirectTo: null,
      effectiveAccessPolicyId: root?._id,
    });
    const read = async () =>
      Object.fromEntries(
        await Promise.all(
          Object.entries({ ownerShared, publicClosed, everyoneButOne, publicRoot, marked, unsetStatus, draft, renaming, unpointed, trashed }).map(
            async ([name, id]) => [name, await ctx.pageAccess.isReadableByEveryone(String(id))],
          ),
        ),
      );

    expect(await read()).toEqual({
      ownerShared: false,
      publicClosed: true,
      everyoneButOne: true,
      publicRoot: true,
      marked: false,
      unsetStatus: true,
      draft: false,
      renaming: false,
      unpointed: true,
      trashed: false,
    });
    evaluator.setRequestAuthorityForTests(crowi, { mode: 'model', version: 1 });
    expect(await read()).toEqual({
      ownerShared: true,
      publicClosed: false,
      everyoneButOne: false,
      publicRoot: true,
      marked: false,
      unsetStatus: true,
      draft: false,
      renaming: false,
      unpointed: false,
      trashed: false,
    });
    expect(await ctx.pageAccess.isReadableByEveryone('not-an-id')).toBe(false);
    expect(await ctx.pageAccess.isReadableByEveryone(String(fixtures.newId()))).toBe(false);
  });
});
