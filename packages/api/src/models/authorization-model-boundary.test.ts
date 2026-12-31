import fs from 'node:fs';
import path from 'node:path';
import mongoose from 'mongoose';
import { clearCollections, collectionOf, makeUser, newId } from 'src/test/authorization-fixtures';
import { crowi } from 'src/test/setup';
import * as accessChangePlanModule from './access-change-plan';
import * as activationModule from './authorization-activation-state';
import * as auditModule from './authorization-audit-event';
import {
  AuthorizationModelError,
  AuthorizationModelOperationalError,
  AuthorizationModelValidationError,
  AuthorizationReadBudgetExceededError,
} from './authorization-model-support';
import * as operationModule from './authorization-operation';
import * as gateModule from './pointer-operation-gate';
import * as grantModule from './page-access-grant';
import * as policyModule from './page-access-policy';
import * as manifestModule from './page-access-snapshot-manifest';
import * as claimModule from './page-link-claim';
import * as shareModule from './page-link-share';
import * as roleModule from './role';
import * as externalKeyModule from './role-external-key';
import * as externalKeyWriteModule from './role-external-key-write-state';
import * as membershipModule from './role-membership';
import * as userModule from './user';
import * as stateModule from './user-authorization-state';

const authorizationModelNames = [
  'Role',
  'RoleMembership',
  'PageAccessPolicy',
  'PageAccessSnapshotManifest',
  'PageAccessGrant',
  'PageLinkClaim',
  'PageLinkShare',
  'UserAuthorizationState',
  'AuthorizationOperation',
  'AuthorizationAuditEvent',
  'RoleExternalKeyWriteState',
  'AuthorizationActivationState',
  'AccessChangePlan',
] as const;

/** Owner module of each authority model: the only file allowed one two-argument compile of it. */
const OWNERS: Record<(typeof authorizationModelNames)[number], string> = {
  Role: 'packages/api/src/models/role.ts',
  RoleMembership: 'packages/api/src/models/role-membership.ts',
  PageAccessPolicy: 'packages/api/src/models/page-access-policy.ts',
  PageAccessSnapshotManifest: 'packages/api/src/models/page-access-snapshot-manifest.ts',
  PageAccessGrant: 'packages/api/src/models/page-access-grant.ts',
  PageLinkClaim: 'packages/api/src/models/page-link-claim.ts',
  PageLinkShare: 'packages/api/src/models/page-link-share.ts',
  UserAuthorizationState: 'packages/api/src/models/user-authorization-state.ts',
  AuthorizationOperation: 'packages/api/src/models/authorization-operation.ts',
  AuthorizationAuditEvent: 'packages/api/src/models/authorization-audit-event.ts',
  RoleExternalKeyWriteState: 'packages/api/src/models/role-external-key-write-state.ts',
  AuthorizationActivationState: 'packages/api/src/models/authorization-activation-state.ts',
  AccessChangePlan: 'packages/api/src/models/access-change-plan.ts',
};

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');
const NAMES = authorizationModelNames.join('|');

const SCAN_ROOTS = (): string[] => {
  const roots = [path.join(REPO_ROOT, 'packages/api/src'), path.join(REPO_ROOT, 'packages/collab/src'), path.join(REPO_ROOT, 'packages/plugin-api/src')];
  for (const entry of fs.readdirSync(path.join(REPO_ROOT, 'packages'))) {
    if (entry.startsWith('plugin-') && fs.existsSync(path.join(REPO_ROOT, 'packages', entry, 'src')))
      roots.push(path.join(REPO_ROOT, 'packages', entry, 'src'));
  }
  return [...new Set(roots)];
};

const productionFiles = (): string[] => {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!['node_modules', 'dist', 'test', '__fixtures__'].includes(entry.name)) walk(full);
      } else if (/\.(ts|tsx|js|mjs)$/.test(entry.name) && !/\.(test|test-d|d|smoke)\.(ts|tsx|js|mjs)$/.test(entry.name)) {
        out.push(full);
      }
    }
  };
  for (const root of SCAN_ROOTS()) walk(root);
  return out;
};

const stripComments = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

/**
 * Accidental-use prevention, not a security boundary: it rejects the ways first-party code could reach an authority
 * Model other than through its owner module's sanctioned exports. Dynamically built names, direct Mongo clients,
 * unsafe casts and third-party in-process plugins are outside what a static scan can see.
 */
export function findBoundaryViolations(files: { file: string; source: string }[]): string[] {
  const violations: string[] = [];
  // `model(...)` as a call, with or without a TypeScript type argument (`mongoose.model<RoleDocument>('Role')`), and with
  // any of the three string quotes.
  const call = `\\bmodel(?:\\s*<[^;]{0,300}?>)?\\s*\\(\\s*['"\`](${NAMES})['"\`]`;
  const twoArg = new RegExp(`${call}\\s*,`, 'g');
  const oneArg = new RegExp(`${call}\\s*\\)`, 'g');

  // The Mongoose registry is rejected as a surface, whatever it is asked for: enumerating or deleting models, and any
  // `.models` read on a Mongoose receiver. `crowi.models` (Crowi's own registry) and injected `deps.models` are not
  // Mongoose receivers and stay legal; a lookup that names an authority model is rejected on every receiver.
  const mongooseReceiver = '(?:mongoose|connection|getMongo\\s*\\(\\s*\\))';
  const registrySurface = new RegExp(
    [
      '\\.modelNames\\s*\\(',
      '\\bdeleteModel\\s*\\(',
      `\\b${mongooseReceiver}\\s*(?:\\?\\.|\\.)\\s*models\\b`,
      `\\b${mongooseReceiver}\\s*(?:\\?\\.)?\\[\\s*['"\`]models['"\`]\\s*\\]`,
      `\\{[^;=]*\\b(?:models|modelNames|deleteModel)\\b[^;=]*\\}\\s*=\\s*[^;]*?\\b${mongooseReceiver}`,
      `\\.models\\s*(?:\\?\\.|\\.)\\s*(?:${NAMES})\\b`,
      `\\.models\\s*(?:\\?\\.)?\\[\\s*['"\`](?:${NAMES})['"\`]\\s*\\]`,
    ].join('|'),
  );

  const modelsDir = path.join(REPO_ROOT, 'packages/api/src/models');
  const ownerBases = new Set(Object.values(OWNERS).map((owner) => path.basename(owner, '.ts')));
  const forbiddenSource = `(?:default|${NAMES}|\\w*Schema|\\w*Model|\\w*Collection|compile\\w+)`;
  const forbiddenName = new RegExp(`^${forbiddenSource}$`);
  const isOwnerModule = (from: string, specifier: string): boolean => {
    const target = (
      specifier.startsWith('src/')
        ? path.join(REPO_ROOT, 'packages/api', specifier)
        : specifier.startsWith('.')
          ? path.resolve(path.dirname(from), specifier)
          : specifier
    ).replace(/\.[cm]?[jt]s$/, '');
    return path.dirname(target) === modelsDir && ownerBases.has(path.basename(target));
  };
  // Names an import clause / destructuring pattern / re-export list binds from the module: `default` for a default
  // import, the source-side name for `a as b` and `a: b`, and the namespace alias for `* as ns`.
  const bindingsOf = (clause: string): { names: string[]; namespace?: string } => {
    const trimmed = clause.trim();
    const names = (trimmed.match(/\{([^}]*)\}/)?.[1] ?? '')
      .split(',')
      .map(
        (part) =>
          part
            .trim()
            .replace(/^type\s+/, '')
            .split(/\s+as\s+|\s*:\s*/)[0],
      )
      .filter(Boolean);
    if (/^\w+/.test(trimmed)) names.unshift('default');
    return { names, namespace: /^\*\s+as\s+(\w+)/.exec(trimmed)?.[1] ?? /^\w+\s*,\s*\*\s+as\s+(\w+)/.exec(trimmed)?.[1] };
  };

  for (const { file, source: raw } of files) {
    const source = stripComments(raw);
    const relative = path.relative(REPO_ROOT, file);
    // Ownership is per model: an owner module may compile only its own model, and only once.
    const compiles = new Map<string, number>();
    for (const match of source.matchAll(twoArg)) compiles.set(match[1], (compiles.get(match[1]) ?? 0) + 1);
    for (const [name, count] of compiles) {
      if (OWNERS[name as keyof typeof OWNERS] !== relative) violations.push(`${relative}: two-argument compile outside its owner module (${name})`);
      else if (count > 1) violations.push(`${relative}: second compile inside the owner module`);
    }
    if (oneArg.test(source)) violations.push(`${relative}: one-argument lookup of an authority model`);
    oneArg.lastIndex = 0;
    if (registrySurface.test(source)) violations.push(`${relative}: registry access`);

    // An owner module is a stranger to every OTHER owner module: no file may take a Model, schema, collection handle or
    // default factory out of an owner module, so only its sanctioned functions cross a module boundary.
    const handles: string[] = [];
    const aliases: string[] = [];
    const take = (clause: string): void => {
      const { names, namespace } = bindingsOf(clause);
      handles.push(...names.filter((name) => forbiddenName.test(name)));
      if (namespace) aliases.push(namespace);
    };
    for (const match of source.matchAll(/\bimport\s+(?!type\b)([^;]*?)\s+from\s+['"]([^'"]+)['"]/g)) {
      if (isOwnerModule(file, match[2])) take(match[1]);
    }
    for (const match of source.matchAll(/\bexport\s+(?!type\b)(\{[^}]*\})\s*from\s+['"]([^'"]+)['"]/g)) {
      if (isOwnerModule(file, match[2])) take(match[1]);
    }
    for (const match of source.matchAll(/\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (!isOwnerModule(file, match[1])) continue;
      const before = source.slice(Math.max(0, (match.index ?? 0) - 300), match.index);
      const destructured = /\{([^{}]*)\}\s*=\s*(?:await\s+)?\(?\s*$/.exec(before);
      if (destructured) take(`{${destructured[1]}}`);
      const alias = /\b(?:const|let|var)\s+(\w+)\s*=\s*(?:await\s+)?\(?\s*$/.exec(before);
      if (alias) aliases.push(alias[1]);
      const member = new RegExp(`^\\)?\\s*(?:\\?\\.|\\.)\\s*(${forbiddenSource})\\b`).exec(source.slice((match.index ?? 0) + match[0].length));
      if (member) handles.push(member[1]);
    }
    // `import * as ns from './role'` (or `const ns = await import(...)`) then `ns.Role` / `ns['Role']`.
    for (const alias of aliases) {
      const member = new RegExp(`\\b${alias}\\s*(?:(?:\\?\\.|\\.)\\s*|(?:\\?\\.)?\\[\\s*['"\`])(${forbiddenSource})\\b`, 'g');
      for (const match of source.matchAll(member)) handles.push(match[1]);
    }
    if (handles.length > 0) violations.push(`${relative}: imports a model handle (${[...new Set(handles)].join(', ')})`);
  }
  return violations;
}

const exportsOf = (module: object): string[] => Object.keys(module).sort();

describe('authorization model boundary', () => {
  afterEach(async () => {
    jest.restoreAllMocks();
    await clearCollections('userauthorizationstates', 'rolememberships', 'pagelinkclaims');
  });

  it('keeps eight authority models out of the runtime registry registers RoleExternalKey and exercises sanctioned APIs', async () => {
    const registered = Object.keys(crowi.models);
    for (const name of authorizationModelNames) expect(registered).not.toContain(name);
    expect(registered).toContain('RoleExternalKey');
    expect(crowi.model('RoleExternalKey').modelName).toBe('RoleExternalKey');

    // Each owner compiled its own Model into the Mongoose registry exactly once, by the bare two-argument form.
    for (const name of authorizationModelNames) expect(mongoose.modelNames()).toContain(name);

    // The sanctioned APIs work end to end without any handle leaving their modules.
    const user = await makeUser(crowi);
    expect(await roleModule.readEveryoneRole(crowi)).toMatchObject({ normalizedName: 'everyone' });
    expect((await roleModule.readActiveRoles(crowi)).items.length).toBeGreaterThan(0);
    expect(await stateModule.readUserAuthorizationState(crowi, user._id)).toMatchObject({ generation: 0 });
    expect(await policyModule.readPolicyByScope(crowi, { kind: 'root' })).not.toBeNull();
    expect(await manifestModule.readSnapshotManifest(crowi, { policyId: newId(), policyRevision: 'a'.repeat(24) as never })).toBeNull();
    expect(await membershipModule.countRoleMemberships(crowi, newId())).toBe(0);
    expect(await claimModule.readPageLinkClaims(crowi, { userId: user._id })).toEqual([]);
    expect(await stateModule.hasRoleMembersPrimary(crowi, newId())).toBe(false);
  });

  it('exposes readEveryoneRole cursor based readActiveRoles and countRoleMemberships without exposing authority models', () => {
    expect(exportsOf(roleModule)).toEqual(
      [
        'MAX_ACTIVE_ROLES',
        'RoleHealthError',
        'applyRoleWrite',
        'checkRoleAdminWriteAvailability',
        'createRole',
        'deactivateRole',
        'ensureEveryoneRoleAtBoot',
        'ensureRoleIndexes',
        'normalizeImportRoleCandidate',
        'normalizeRoleName',
        'preflightRoleDeactivation',
        'readActiveRoles',
        'readAllActiveRoles',
        'readEveryoneRole',
        'readImportEveryoneHealth',
        'readImportRoleCreation',
        'readImportRolePlanFacts',
        'readRoleAdminWriteEvidence',
        'readRoleDeactivationState',
        'releaseRoleAdminReservation',
        'renameRole',
        'reserveRoleAdminWrite',
        'updateRolePresentation',
      ].sort(),
    );
    expect(exportsOf(membershipModule)).toEqual([
      'addRoleMembership',
      'countRoleMemberships',
      'ensureRoleMembershipIndexes',
      'readImportRoleMembership',
      'readImportRoleMemberships',
      'readRoleMemberships',
      'reconcileRoleMembershipsForUser',
      'removeRoleMembership',
    ]);
    // The cursor is part of the sanctioned Role read: an exclusive `after`, not an offset.
    expect(roleModule.readActiveRoles.length).toBeLessThanOrEqual(2);
  });

  it('exposes exactly readCurrentPolicy readPolicyByScope and readPolicyHeadsByPrincipals for policy reads without exposing the policy model', () => {
    const reads = exportsOf(policyModule).filter((name) => name.startsWith('read'));
    // The hierarchy operations add one more head read (the page-scope policies of given anchor Pages, for the region
    // scan), and the reverse table of a batch move another (several heads by id in one read).
    expect(reads).toEqual(['readCurrentPolicies', 'readCurrentPolicy', 'readPageScopePoliciesByAnchors', 'readPolicyByScope', 'readPolicyHeadsByPrincipals']);
    expect(exportsOf(policyModule)).toEqual([
      'ensurePageAccessPolicyIndexes',
      // Probes that return no policy content: the boot and the backfill refuse policy data without an activation row, and the
      // recovery repair asks for the id of a Page's own row, which it must know even when that row cannot be read.
      'findPolicyIdOfPage',
      'hasPageScopePolicy',
      'insertHeadedPolicy',
      'readCurrentPolicies',
      'readCurrentPolicy',
      'readPageScopePoliciesByAnchors',
      'readPolicyByScope',
      'readPolicyHeadsByPrincipals',
      'scanPageScopePolicies',
      'scanPolicyHeadsForInventory',
      'swapHead',
    ]);
  });

  it('hands the import step reads out as plain values, never a model', async () => {
    const user = await makeUser(crowi);
    const creation = await roleModule.readImportRoleCreation(crowi, { roleId: newId(), normalizedName: 'everyone' });
    expect(creation).toMatchObject({ row: null, reservedName: true, nameTaken: true });
    expect(await membershipModule.readImportRoleMembership(crowi, { roleId: newId(), userId: user._id })).toBeNull();
    const actor = await stateModule.readImportActorState(crowi, user._id);
    expect(actor).toEqual({ generation: 0, roleIds: [], createdAt: null });
  });

  it('answers the import plan reads with plain values without writing a row', async () => {
    const names = ['roles', 'pointeroperationgates', 'pageaccesssnapshotmanifests'];
    const countRows = () => Promise.all(names.map((name) => mongoose.connection.collection(name).countDocuments()));
    const before = await countRows();

    const everyone = await roleModule.readImportEveryoneHealth(crowi);
    expect(typeof everyone).toBe('string');
    const facts = await roleModule.readImportRolePlanFacts(crowi, { ids: [everyone as string, newId().toHexString()], names: ['everyone', 'nobody'] });
    expect(facts).toEqual({ occupiedIds: [everyone], occupiedNormalizedNames: ['everyone'], activeCount: expect.any(Number), invalidRoleIds: [] });
    expect(await gateModule.readImportPointerGate(crowi)).toEqual({ epoch: 0, operationId: null });
    expect(await manifestModule.readOccupiedImportManifestIds(crowi, [newId()])).toEqual([]);

    expect(await countRows()).toEqual(before);
  });

  it('includes the everyone identity role cursor membership count scope policy and principal policy cursor reads in the exact sanctioned surface', () => {
    const surface = [...exportsOf(roleModule), ...exportsOf(membershipModule), ...exportsOf(policyModule)];
    for (const name of [
      'readEveryoneRole',
      'readActiveRoles',
      'readRoleMemberships',
      'countRoleMemberships',
      'readCurrentPolicy',
      'readPolicyByScope',
      'readPolicyHeadsByPrincipals',
    ]) {
      expect(surface).toContain(name);
    }
  });

  it('exports only sanctioned authority reads including the bounded role witness CAS commands and index bootstrap functions while rejecting lookup and duplicate compile paths', () => {
    expect(exportsOf(stateModule)).toEqual(
      [
        'MAX_CLAIMS_PER_USER',
        'MAX_ROLES_PER_USER',
        'assessManagerLoss',
        'captureConfirmedLinkClaimantIds',
        'compareAndSetClaims',
        'compareAndSetRoleIds',
        'countClaimReservationsPrimary',
        'countUsersWithPageClaimPrimary',
        'discardPageLinkClaimSlot',
        'ensureUserAuthorizationStateIndexes',
        'findActiveEveryoneManageWitness',
        'findActiveRoleManageWitness',
        'findPageClaimHoldersPrimary',
        'findUserIdsWithPageClaimPrimary',
        'hasRoleMembersPrimary',
        'listClaimedPageIdsPrimary',
        'promotePageLinkClaimSlot',
        'readImportActorState',
        'readPageLinkClaimSlotPrimary',
        'readRoleIdsCasEvidence',
        'readRoleMembersByRoleIdsPrimary',
        'readUserAuthorizationState',
        'readUserAuthorizationStatesByIds',
        'reconcileActorRelations',
        'replayRoleRemoval',
        'scanUserAuthorizationStates',
        'reservePageLinkClaimSlot',
      ].sort(),
    );
    expect(exportsOf(grantModule)).toEqual([
      'SnapshotIntegrityError',
      'countGrantsForHead',
      'ensurePageAccessGrantIndexes',
      'readCurrentPolicyGrants',
      'readCurrentPolicyGrantsForHeads',
      'readSnapshotGrants',
      'readVerifiedSnapshotGrants',
      'toStoredBinding',
      'upsertSnapshotGrants',
    ]);
    expect(exportsOf(manifestModule)).toEqual([
      'claimSnapshotManifest',
      'completeSnapshotManifest',
      'ensurePageAccessSnapshotManifestIndexes',
      'readOccupiedImportManifestIds',
      'readSnapshotManifest',
      'readSnapshotManifests',
      'scanSnapshotManifests',
    ]);
    expect(exportsOf(claimModule)).toEqual([
      'addPageLinkClaim',
      'checkPageLinkClaimRelations',
      'ensurePageLinkClaimIndexes',
      'readPageLinkClaims',
      'reconcilePageLinkClaimsForUser',
      'removePageLinkClaim',
      'scanPageLinkClaimActors',
    ]);
    expect(exportsOf(shareModule)).toEqual([
      'capturePageLinkSharePresence',
      'deletePageLinkShare',
      'deletePageLinkShares',
      'ensurePageLinkShare',
      'ensurePageLinkShareIndexes',
      'listPageLinkSharePageIds',
      'readPageLinkShare',
      'rotatePageLinkShare',
    ]);
    // The operation module's sanctioned persistence: the semantic operations only, never a filter or a handle.
    expect(exportsOf(operationModule)).toEqual([
      'AUTHORIZATION_OPERATION_LEASE_MS',
      'beginAuthorizationOperationRow',
      'claimOperationForRepair',
      'claimRepairObligations',
      'ensureAuthorizationOperationIndexes',
      'failAuthorizationOperationInvalidIntent',
      'findExpiredPendingOperations',
      'findPendingMutationOperationPrimary',
      'findRepairCorrelatedOperations',
      'isRecoveryMaintenanceCapability',
      'latchRepairRegionAdoptedAway',
      'listPendingOperationsOfCommand',
      'listPendingPathPrefixOperations',
      'markRecoveryRequired',
      'mintRecoveryMaintenanceCapability',
      'readAuthorizationOperationByIdentity',
      'readAuthorizationOperationPrimary',
      'readPrimaryServerTime',
      'readRepairCorrelation',
      'reclaimExpiredLease',
      'recordProgress',
      'releaseAuthorizationOperationLease',
      'renewLease',
      'scanRecoveryRequiredOperations',
      'terminalize',
      'validateEnvelopeField',
    ]);
    // The plan module's sanctioned persistence: the closed CAS functions only, never a filter or a handle.
    expect(exportsOf(accessChangePlanModule)).toEqual([
      'attachAccessChangeOperation',
      'claimAccessChangeExecution',
      'countOpenAccessChangePlans',
      'countPendingAccessChangePlans',
      'createAccessChangePlan',
      'ensureAccessChangePlanIndexes',
      'expireAccessChangePlan',
      'readAccessChangePlan',
      'readAccessChangePlanByCreationKey',
      'readAccessChangePlans',
      'readExecutingAccessChangePlans',
      'rejectAccessChangePlan',
      'settleAccessChangePlan',
      'staleAccessChangePlan',
      'storeAccessChangeReview',
    ]);
    // No module exports a Model, a schema, a compile function or a default factory.
    for (const module of [
      roleModule,
      membershipModule,
      policyModule,
      grantModule,
      manifestModule,
      claimModule,
      stateModule,
      operationModule,
      auditModule,
      externalKeyWriteModule,
      activationModule,
      accessChangePlanModule,
    ]) {
      expect(exportsOf(module).filter((name) => /^(default|compile\w*|\w*Schema|\w*Model)$/.test(name))).toEqual([]);
    }
  });

  it('D-2 / D-2a の非登録・owner/export/source gate と RoleExternalKey の登録維持', () => {
    // The audit trail and the external-key write evidence stay out of the runtime registry like the authority models,
    // while the current external-key mapping remains an ordinary registered model.
    const registered = Object.keys(crowi.models);
    expect(registered).not.toContain('AuthorizationAuditEvent');
    expect(registered).not.toContain('RoleExternalKeyWriteState');
    expect(registered).toContain('RoleExternalKey');
    expect(mongoose.modelNames()).toEqual(expect.arrayContaining(['AuthorizationAuditEvent', 'RoleExternalKeyWriteState']));

    // Each exports functions only: the facade, the index bootstrap and (for the audit) the cursor codec.
    expect(exportsOf(auditModule)).toEqual([
      'appendAuthorizationAuditEvent',
      'decodeAuthorizationAuditCursor',
      'encodeAuthorizationAuditCursor',
      'ensureAuthorizationAuditEventIndexes',
      'readAuthorizationAuditEventByOperationId',
      'readAuthorizationAuditEvents',
    ]);
    expect(exportsOf(externalKeyWriteModule)).toEqual([
      'applyRoleExternalKeyWrite',
      'ensureRoleExternalKeyWriteStateIndexes',
      'readRoleExternalKeyWriteEvidence',
      'releaseRoleExternalKeyReservation',
      'reserveRoleExternalKeyWrite',
    ]);
    // The mapping module keeps its registered Model and gains only sanctioned reads and the delete cleanup.
    expect(exportsOf(externalKeyModule)).toEqual([
      'EXTERNAL_KEY_LABEL_MAX',
      'RoleExternalKey',
      'cleanupRoleExternalKeys',
      'ensureRoleExternalKeyIndexes',
      'findRoleExternalKey',
      'readProviderMappings',
      'readRoleExternalKeys',
      'readRoleMappingProviders',
    ]);

    // The source gate polices the two new names exactly like the eight: one owner compile, no lookup, no handle import.
    const stranger = path.join(REPO_ROOT, 'packages/api/src/hono/handlers/x.ts');
    expect(findBoundaryViolations([{ file: stranger, source: "crowi.getMongo().model('AuthorizationAuditEvent')" }]).join()).toMatch(/one-argument lookup/);
    expect(findBoundaryViolations([{ file: stranger, source: "mongoose.model('RoleExternalKeyWriteState', schema);" }]).join()).toMatch(
      /two-argument compile outside/,
    );
    expect(findBoundaryViolations([{ file: stranger, source: "import { auditSchema } from 'src/models/authorization-audit-event';" }]).join()).toMatch(
      /imports a model handle/,
    );
    expect(
      findBoundaryViolations([{ file: stranger, source: "import { readAuthorizationAuditEvents } from 'src/models/authorization-audit-event';" }]),
    ).toEqual([]);
    for (const name of ['AuthorizationAuditEvent', 'RoleExternalKeyWriteState'] as const) {
      const source = stripComments(fs.readFileSync(path.join(REPO_ROOT, OWNERS[name]), 'utf8'));
      expect(source).toMatch(/let compiled: Model</);
      expect(source).not.toMatch(/export default/);
    }
  });

  // Case: D-1 の private compile / 非登録 / handle 非公開、source gate の違反 fixture と C-5 の message / cause / serialization
  it('keeps the activation state owner private unregistered and policed by the source gate', async () => {
    // Out of the runtime registry and the plugin surface; compiled once by its owner.
    expect(Object.keys(crowi.models)).not.toContain('AuthorizationActivationState');
    expect(mongoose.modelNames()).toContain('AuthorizationActivationState');
    expect(mongoose.model('AuthorizationActivationState').schema.options).toMatchObject({ autoIndex: false, autoCreate: false });
    for (const file of ['packages/api/src/models/index.ts', 'packages/api/src/plugin/plugin-context.ts', 'packages/api/src/plugin/authorization-models.ts']) {
      expect({
        file,
        mentions: /authorization-activation-state|AuthorizationActivationState/.test(fs.readFileSync(path.join(REPO_ROOT, file), 'utf8')),
      }).toEqual({
        file,
        mentions: false,
      });
    }
    // Only sanctioned functions and the sanitized error class leave the module: no Model, schema, query or collection.
    expect(exportsOf(activationModule)).toEqual([
      'ActivationStateError',
      'CUTOVER_MODE_ORDER',
      'CutoverError',
      'advanceCutover',
      'beginCutoverEvidence',
      'enableActivationArm',
      'ensureActivationRow',
      'ensureAuthorizationActivationStateIndexes',
      'ensureBornModelActivationRow',
      'hasActivationRow',
      'isBornModelCutover',
      'readActivationAndCutover',
      'readActivationState',
      'readCutoverState',
      'recordCutoverReconciliation',
      'rollbackCutover',
      'validateCutoverEvidence',
    ]);
    const owner = stripComments(fs.readFileSync(path.join(REPO_ROOT, OWNERS.AuthorizationActivationState), 'utf8'));
    expect(owner).toMatch(/let compiled: Model</);
    expect(owner).not.toMatch(/export (const|let|function) compile|export default/);

    const stranger = path.join(REPO_ROOT, 'packages/api/src/service/page-access/x.ts');
    expect(findBoundaryViolations([{ file: stranger, source: "mongoose.model('AuthorizationActivationState')" }]).join()).toMatch(/one-argument lookup/);
    expect(findBoundaryViolations([{ file: stranger, source: "mongoose.model('AuthorizationActivationState', schema);" }]).join()).toMatch(
      /two-argument compile outside/,
    );
    expect(findBoundaryViolations([{ file: stranger, source: "crowi.getMongo().models['AuthorizationActivationState']" }]).join()).toMatch(/registry access/);
    expect(
      findBoundaryViolations([{ file: stranger, source: "import { activationSchema } from 'src/models/authorization-activation-state';" }]).join(),
    ).toMatch(/imports a model handle/);
    expect(
      findBoundaryViolations([
        { file: stranger, source: "import { compileAuthorizationActivationState } from 'src/models/authorization-activation-state';" },
      ]).join(),
    ).toMatch(/imports a model handle/);
    expect(findBoundaryViolations([{ file: stranger, source: "import { readActivationState } from 'src/models/authorization-activation-state';" }])).toEqual(
      [],
    );

    // Its errors carry a fixed code and nothing from the row or the driver.
    const seeded = await collectionOf('authorizationactivationstates').find({}).toArray();
    await collectionOf('authorizationactivationstates').deleteMany({});
    await collectionOf('authorizationactivationstates').insertOne({ _id: 'global', arms: { secret: 'value-0123456789abcdef01234567' } } as never);
    const corrupt = await activationModule.readActivationState(crowi).catch((e: unknown) => e);
    await collectionOf('authorizationactivationstates').deleteMany({});
    if (seeded.length > 0) await collectionOf('authorizationactivationstates').insertMany(seeded);
    expect(corrupt).toBeInstanceOf(activationModule.ActivationStateError);
    expect(corrupt).toBeInstanceOf(AuthorizationModelError);
    expect(`${(corrupt as Error).message} ${JSON.stringify(corrupt)} ${String((corrupt as Error).cause ?? '')}`).not.toMatch(/secret|value-|0123456789/);
    expect((corrupt as Error).message).toBe('authorization activation state rejected: activation-state-corrupt');
  });

  it('allows one owner compile and rejects a one argument lookup a nonowner two argument compile a second owner compile and an authority handle import', () => {
    // The real tree is clean: each owner compiles once and nobody else reaches a Model.
    const files = productionFiles().map((file) => ({ file, source: fs.readFileSync(file, 'utf8') }));
    expect(findBoundaryViolations(files)).toEqual([]);
    for (const [name, owner] of Object.entries(OWNERS)) {
      const source = stripComments(fs.readFileSync(path.join(REPO_ROOT, owner), 'utf8'));
      expect((source.match(new RegExp(`\\bmodel(?:\\s*<[^;]{0,300}?>)?\\s*\\(\\s*['"\`]${name}['"\`]\\s*,`, 'g')) ?? []).length).toBe(1);
    }

    // Negative fixtures: each forbidden shape is caught, and the sanctioned owner compile is not.
    const owner = path.join(REPO_ROOT, OWNERS.Role);
    expect(findBoundaryViolations([{ file: owner, source: "let c; c ??= model('Role', roleSchema);" }])).toEqual([]);
    expect(findBoundaryViolations([{ file: owner, source: "model('Role', a); model('Role', b);" }])).toEqual([
      `${OWNERS.Role}: second compile inside the owner module`,
    ]);
    const stranger = path.join(REPO_ROOT, 'packages/api/src/hono/handlers/x.ts');
    expect(findBoundaryViolations([{ file: stranger, source: "mongoose.model('Role', schema);" }]).join()).toMatch(/two-argument compile outside/);
    expect(findBoundaryViolations([{ file: stranger, source: "crowi.getMongo().model('PageAccessGrant')" }]).join()).toMatch(/one-argument lookup/);
    expect(findBoundaryViolations([{ file: stranger, source: "mongoose.connection.models['Role']" }]).join()).toMatch(/registry access/);
    expect(findBoundaryViolations([{ file: stranger, source: "mongoose.modelNames().includes('Role')" }]).join()).toMatch(/registry access/);
    expect(findBoundaryViolations([{ file: stranger, source: "import { Role } from 'src/models/role';" }]).join()).toMatch(/imports a model handle/);
    const sibling = path.join(REPO_ROOT, 'packages/api/src/models/other.ts');
    expect(findBoundaryViolations([{ file: sibling, source: "import { roleSchema } from './role';" }]).join()).toMatch(/imports a model handle \(roleSchema\)/);
    expect(findBoundaryViolations([{ file: stranger, source: "import x from '../../models/page-access-policy';" }]).join()).toMatch(
      /imports a model handle \(default\)/,
    );
    expect(findBoundaryViolations([{ file: stranger, source: "import { readEveryoneRole } from 'src/models/role';" }])).toEqual([]);
    // Words in comments do not count.
    expect(findBoundaryViolations([{ file: stranger, source: "// model('Role')\n/* model('Role', schema) */" }])).toEqual([]);

    // Ownership is per model: an owner module compiling ANOTHER authority model is a violation, and its own is not.
    expect(findBoundaryViolations([{ file: owner, source: "model('PageAccessPolicy', schema);" }])).toEqual([
      `${OWNERS.Role}: two-argument compile outside its owner module (PageAccessPolicy)`,
    ]);
    expect(findBoundaryViolations([{ file: owner, source: "model('Role', roleSchema); model('RoleMembership', schema);" }])).toEqual([
      `${OWNERS.Role}: two-argument compile outside its owner module (RoleMembership)`,
    ]);
    // A type argument does not hide a lookup or a compile, and neither does another quote style.
    expect(findBoundaryViolations([{ file: stranger, source: "mongoose.model<RoleDocument>('Role')" }]).join()).toMatch(/one-argument lookup/);
    expect(findBoundaryViolations([{ file: stranger, source: 'mongoose.model<Model<Foo<Bar>>>("PageAccessGrant")' }]).join()).toMatch(/one-argument lookup/);
    expect(findBoundaryViolations([{ file: stranger, source: 'crowi.getMongo().model(`UserAuthorizationState`)' }]).join()).toMatch(/one-argument lookup/);
    expect(findBoundaryViolations([{ file: stranger, source: "mongoose.model < RoleDocument > ( 'Role' )" }]).join()).toMatch(/one-argument lookup/);
    expect(findBoundaryViolations([{ file: stranger, source: "mongoose.model<RoleDocument>('Role', schema);" }]).join()).toMatch(
      /two-argument compile outside/,
    );
    expect(findBoundaryViolations([{ file: owner, source: "model<RoleDocument>('Role', a); model<RoleDocument>('Role', b);" }])).toEqual([
      `${OWNERS.Role}: second compile inside the owner module`,
    ]);
    expect(findBoundaryViolations([{ file: owner, source: "compiled ??= model<RoleFields>('Role', roleSchema) as unknown as Model<RoleFields>;" }])).toEqual(
      [],
    );
    // The registry can also be reached by property access or through the global registry.
    expect(findBoundaryViolations([{ file: stranger, source: 'mongoose.connection.models.Role' }]).join()).toMatch(/registry access/);
    expect(findBoundaryViolations([{ file: stranger, source: "mongoose.models['PageAccessPolicy']" }]).join()).toMatch(/registry access/);
    // Whatever the receiver expression is, a registry lookup that names an authority model is rejected on its own.
    const registry = `${path.relative(REPO_ROOT, stranger)}: registry access`;
    for (const source of [
      "crowi.getMongo().models['Role']",
      'crowi.getMongo().models["PageLinkClaim"]',
      'crowi.getMongo().models.Role',
      'crowi.getMongo().models?.AuthorizationOperation',
      'db.models\n  .UserAuthorizationState',
      "const m = crowi.getMongo(); m.models['Role']",
      'crowi.models.Role',
      'crowi.models.Role',
    ]) {
      expect([source, findBoundaryViolations([{ file: stranger, source }])]).toEqual([source, [registry]]);
    }
    // The registry surface itself is rejected even when no authority model is spelled out.
    for (const source of [
      'mongoose.modelNames()',
      'crowi.getMongo().modelNames()',
      'mongoose.connection.modelNames( )',
      'mongoose.deleteModel(name)',
      'mongoose.connection.deleteModel(name)',
      'const all = mongoose.models;',
      'const all = mongoose.connection.models;',
      'const all = crowi.getMongo().models;',
      'const all = crowi.getMongo().connection?.models;',
      "const all = mongoose['models'];",
      'const { models } = mongoose;',
      'const { models } = crowi.getMongo();',
      'const { connection: { models } } = mongoose;',
      'const { modelNames } = mongoose.connection;',
    ]) {
      expect([source, findBoundaryViolations([{ file: stranger, source }])]).toEqual([source, [registry]]);
    }
    // Crowi's own model registry, injected `deps.models` and unrelated `models` properties are not the Mongoose registry.
    for (const source of [
      "crowi.models['Page']",
      'const Page = deps.models.Page as PageModel;',
      'const { models } = deps;',
      'this.models[name] = model;',
      'opts.models.User; const known = Object.keys(crowi.models);',
      '// mongoose.modelNames() and mongoose.connection.models.Role in a comment',
    ]) {
      expect([source, findBoundaryViolations([{ file: stranger, source }])]).toEqual([source, []]);
    }

    // An owner module is a stranger to every OTHER owner module: it may call the sanctioned functions and nothing else.
    const policyOwner = path.join(REPO_ROOT, OWNERS.PageAccessPolicy);
    const imported = `${OWNERS.PageAccessPolicy}: imports a model handle`;
    expect(findBoundaryViolations([{ file: policyOwner, source: 'import { Role } from "./role";' }])).toEqual([`${imported} (Role)`]);
    expect(findBoundaryViolations([{ file: policyOwner, source: "import { Role as R, readEveryoneRole } from './role';" }])).toEqual([`${imported} (Role)`]);
    expect(findBoundaryViolations([{ file: policyOwner, source: "import { roleSchema } from 'src/models/role';" }])).toEqual([`${imported} (roleSchema)`]);
    expect(findBoundaryViolations([{ file: policyOwner, source: "import {\n  readActiveRoles,\n  RoleModel,\n} from './role.js';" }])).toEqual([
      `${imported} (RoleModel)`,
    ]);
    expect(findBoundaryViolations([{ file: policyOwner, source: "import roleFactory from './role';" }])).toEqual([`${imported} (default)`]);
    expect(findBoundaryViolations([{ file: policyOwner, source: "import { type Role, readEveryoneRole } from './role';" }])).toEqual([`${imported} (Role)`]);
    expect(findBoundaryViolations([{ file: policyOwner, source: "import { rolesCollection } from './role-membership';" }])).toEqual([
      `${imported} (rolesCollection)`,
    ]);
    expect(findBoundaryViolations([{ file: policyOwner, source: "export { Role, readEveryoneRole } from './role';" }])).toEqual([`${imported} (Role)`]);
    expect(findBoundaryViolations([{ file: policyOwner, source: "import * as roles from './role';\nroles.Role.find();" }])).toEqual([`${imported} (Role)`]);
    expect(findBoundaryViolations([{ file: policyOwner, source: "import * as roles from './role';\nroles['RoleMembership'];" }])).toEqual([
      `${imported} (RoleMembership)`,
    ]);
    expect(findBoundaryViolations([{ file: policyOwner, source: "const { Role } = require('./role');" }])).toEqual([`${imported} (Role)`]);
    expect(findBoundaryViolations([{ file: policyOwner, source: "const { Role: R } = await import('./role');" }])).toEqual([`${imported} (Role)`]);
    expect(findBoundaryViolations([{ file: policyOwner, source: "const roles = await import('./role');\nroles.roleSchema;" }])).toEqual([
      `${imported} (roleSchema)`,
    ]);
    expect(findBoundaryViolations([{ file: policyOwner, source: "(await import('./role')).Role;" }])).toEqual([`${imported} (Role)`]);
    // The sanctioned functions cross an owner boundary freely, whatever the import shape.
    for (const source of [
      "import { readEveryoneRole } from './role';",
      "import { readEveryoneRole as everyone, readActiveRoles } from 'src/models/role';",
      "import type { Role } from './role';",
      "import * as roles from './role';\nroles.readEveryoneRole();",
      "const { readEveryoneRole } = await import('./role');",
      "export { readEveryoneRole } from './role';",
      "import { AuthorizationModelError } from './authorization-model-support';",
      "import { Role } from './role-external-key';",
    ]) {
      expect([source, findBoundaryViolations([{ file: policyOwner, source }])]).toEqual([source, []]);
    }
    // A module outside the models directory that merely shares an owner's file name is not an owner module.
    expect(findBoundaryViolations([{ file: stranger, source: "import { Role } from '../services/role';" }])).toEqual([]);
    // A model that is not an authority model is none of the gate's business.
    expect(findBoundaryViolations([{ file: stranger, source: "mongoose.model<UserDocument>('User'); model('RoleExternalKey', schema);" }])).toEqual([]);
  });

  it('keeps authority handles private permits only each owner single compile and leaves runtime Page boundary behavior to the operations leaf', () => {
    for (const owner of Object.values(OWNERS)) {
      const source = stripComments(fs.readFileSync(path.join(REPO_ROOT, owner), 'utf8'));
      // The compiled Model lives in a module-level `let` and nothing exported returns it.
      expect(source).toMatch(/let compiled: Model</);
      expect(source).not.toMatch(/export (const|let|function) compile/);
      expect(source).not.toMatch(/export default/);
    }
    // Deactivation and the relation writers only accept the capability their sanctioned producer mints.
    const roleSource = stripComments(fs.readFileSync(path.join(REPO_ROOT, OWNERS.Role), 'utf8'));
    expect(roleSource).toContain('assertRuntimeBrand(MODULE, input?.permit, RUNTIME_BRANDS.roleDeactivationPermit');
    // The Page keeps its existing runtime model; the read-only views are additive types only.
    const pageSource = fs.readFileSync(path.join(REPO_ROOT, 'packages/api/src/models/page.ts'), 'utf8');
    expect(pageSource).toMatch(/export type PageDocumentReadView/);
    expect(pageSource).toMatch(/export interface PageModelReadView/);
    expect(pageSource).not.toMatch(/PAGE_WRITE_SITES|installPageWriteBoundary/);
  });

  it('excludes test d files from the build config and includes them only through the type-check project', () => {
    const build = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'packages/api/tsconfig.json'), 'utf8')) as { exclude: string[] };
    const typecheck = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'packages/api/tsconfig.typecheck.json'), 'utf8')) as {
      extends: string;
      exclude: string[];
    };
    expect(build.exclude).toContain('**/*.test-d.ts');
    expect(typecheck.extends).toBe('./tsconfig.json');
    expect(typecheck.exclude).not.toContain('**/*.test-d.ts');
    expect(typecheck.exclude).toEqual(expect.arrayContaining(['**/*.test.ts', '**/*.test.js', 'src/test/**/*', 'dist']));
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'packages/api/package.json'), 'utf8')) as { scripts: Record<string, string> };
    expect(pkg.scripts['type-check']).toBe('node --max-old-space-size=8192 node_modules/typescript/bin/tsc --noEmit -p tsconfig.typecheck.json');
    // The build script uses the plain config, so `.test-d.ts` never reaches `dist`.
    expect(pkg.scripts.build).toBe('node --max-old-space-size=8192 node_modules/typescript/bin/tsc && tsc-alias');
  });

  it('limits pageAccessTransitionSchema imports to the page schema module and its test', () => {
    const importers = productionFiles()
      .filter((file) => /pageAccessTransitionSchema/.test(stripComments(fs.readFileSync(file, 'utf8'))))
      .map((file) => path.relative(REPO_ROOT, file))
      .sort();
    // Only the defining module and the Page schema declaration mention it.
    expect(importers).toEqual(['packages/api/src/models/access-components.ts', 'packages/api/src/models/page.ts']);
  });

  it('maps authority model driver failures to redacted operational errors', async () => {
    const secret = 'E11000 duplicate key { normalizedName: "top secret role" } for user 0123456789abcdef01234567';
    const outcomes: [string, () => Promise<unknown>][] = [
      ['authorization-activation-state', () => activationModule.readActivationState(crowi)],
      ['role', () => roleModule.readActiveRoles(crowi)],
      ['role-membership', () => membershipModule.readRoleMemberships(crowi, { roleId: newId() })],
      ['page-link-claim', () => claimModule.readPageLinkClaims(crowi, { pageId: newId() })],
      ['page-access-policy', () => policyModule.readCurrentPolicy(crowi, newId())],
      ['page-access-snapshot-manifest', () => manifestModule.readSnapshotManifest(crowi, { policyId: newId(), policyRevision: 'a'.repeat(24) as never })],
      ['page-access-grant', () => grantModule.readSnapshotGrants(crowi, { policyId: newId(), policyRevision: 'a'.repeat(24) as never })],
      ['user-authorization-state', () => stateModule.readUserAuthorizationState(crowi, newId())],
      ['user', () => userModule.findActiveUserIdsPrimary(crowi, { ids: [newId()], limit: 1 })],
    ];
    const summary: Record<string, unknown> = {};
    for (const [module, run] of outcomes) {
      const spy = jest.spyOn(mongoose.Query.prototype, 'exec').mockRejectedValue(Object.assign(new Error(secret), { code: 121 }));
      const error = await run().catch((e: unknown) => e);
      spy.mockRestore();
      expect(error).toBeInstanceOf(AuthorizationModelOperationalError);
      expect(error).toBeInstanceOf(AuthorizationModelError);
      expect(`${(error as Error).message} ${JSON.stringify(error)}`).not.toMatch(/E11000|secret|normalizedName|0123456789abcdef|duplicate/);
      summary[module] = { name: (error as Error).name, code: (error as AuthorizationModelError).code, message: (error as Error).message };
    }
    expect(summary).toMatchInlineSnapshot(`
{
  "authorization-activation-state": {
    "code": "operation-failed",
    "message": "authorization model operation failed in authorization-activation-state",
    "name": "AuthorizationModelOperationalError",
  },
  "page-access-grant": {
    "code": "operation-failed",
    "message": "authorization model operation failed in page-access-grant",
    "name": "AuthorizationModelOperationalError",
  },
  "page-access-policy": {
    "code": "operation-failed",
    "message": "authorization model operation failed in page-access-policy",
    "name": "AuthorizationModelOperationalError",
  },
  "page-access-snapshot-manifest": {
    "code": "operation-failed",
    "message": "authorization model operation failed in page-access-snapshot-manifest",
    "name": "AuthorizationModelOperationalError",
  },
  "page-link-claim": {
    "code": "operation-failed",
    "message": "authorization model operation failed in page-link-claim",
    "name": "AuthorizationModelOperationalError",
  },
  "role": {
    "code": "operation-failed",
    "message": "authorization model operation failed in role",
    "name": "AuthorizationModelOperationalError",
  },
  "role-membership": {
    "code": "operation-failed",
    "message": "authorization model operation failed in role-membership",
    "name": "AuthorizationModelOperationalError",
  },
  "user": {
    "code": "operation-failed",
    "message": "authorization model operation failed in user",
    "name": "AuthorizationModelOperationalError",
  },
  "user-authorization-state": {
    "code": "operation-failed",
    "message": "authorization model operation failed in user-authorization-state",
    "name": "AuthorizationModelOperationalError",
  },
}
`);
    expect(await collectionOf('roles').countDocuments({})).toBeGreaterThan(0);
  });

  describe('追加sanctioned export、raw Model不公開、operational error redaction', () => {
    it('mints the maintenance capability only in the maintenance entry, exposes no handle, and redacts a driver failure of every repair claim', async () => {
      // The capability's mint is imported by exactly one production file: the stopped-maintenance entry.
      const importers = productionFiles()
        .map((file) => ({ file: path.relative(REPO_ROOT, file), source: stripComments(fs.readFileSync(file, 'utf8')) }))
        .filter(({ file, source }) => file !== 'packages/api/src/models/authorization-operation.ts' && /\bmintRecoveryMaintenanceCapability\b/.test(source))
        .map(({ file }) => file);
      expect(importers).toEqual(['packages/api/src/service/page-access/recovery-repair-maintenance.ts']);
      // No Model, schema or filter crosses with the new claims.
      for (const name of [
        'claimOperationForRepair',
        'claimRepairObligations',
        'latchRepairRegionAdoptedAway',
        'findRepairCorrelatedOperations',
        'readAuthorizationAuditEventByOperationId',
      ])
        expect(
          typeof (operationModule as Record<string, unknown>)[name] === 'function' || typeof (auditModule as Record<string, unknown>)[name] === 'function',
        ).toBe(true);
      expect(findBoundaryViolations(productionFiles().map((file) => ({ file, source: fs.readFileSync(file, 'utf8') })))).toEqual([]);

      // A driver failure reaches the caller as the redacted operational error, never as its own text.
      const injected = (await import('src/test/authorization-fixtures')).newDriverFailure();
      const { failNativeCalls, expectRedactedOperationalError } = await import('src/test/authorization-fixtures');
      const failing = failNativeCalls('authorizationoperations', 'updateOne', injected);
      for (const run of [
        () =>
          operationModule.claimOperationForRepair(crowi, {
            id: newId(),
            repairOperationId: newId(),
            owner: 'o',
            capability: operationModule.mintRecoveryMaintenanceCapability(),
          }),
        () => operationModule.claimRepairObligations(crowi, { id: newId(), repairOperationId: newId(), owner: 'o' }),
        () => operationModule.latchRepairRegionAdoptedAway(crowi, { id: newId(), token: 't', repairOperationId: newId() }),
      ]) {
        let thrown: unknown;
        try {
          await run();
        } catch (err) {
          thrown = err;
        }
        expectRedactedOperationalError(thrown, injected);
      }
      failing.restore();
      const findFailing = failNativeCalls('authorizationauditevents', 'findOne', injected);
      let thrown: unknown;
      try {
        await auditModule.readAuthorizationAuditEventByOperationId(crowi, newId().toHexString());
      } catch (err) {
        thrown = err;
      }
      findFailing.restore();
      expect(thrown).toBeInstanceOf(AuthorizationModelOperationalError);
    });

    it('reads many actor states in one query: input order, empty state for a missing row, rejected sizes and duplicates, budget enforced', async () => {
      const a = await makeUser(crowi);
      const b = await makeUser(crowi);
      const missing = newId();
      const rows = await stateModule.readUserAuthorizationStatesByIds(crowi, [b._id, missing, a._id]);
      expect(rows.map((r) => r.userId.toHexString())).toEqual([b._id, missing, a._id].map((id) => id.toHexString()));
      expect(rows[1]).toMatchObject({ generation: 0, roleIds: [], claims: [] });

      await expect(stateModule.readUserAuthorizationStatesByIds(crowi, [])).rejects.toBeInstanceOf(AuthorizationModelValidationError);
      await expect(
        stateModule.readUserAuthorizationStatesByIds(
          crowi,
          Array.from({ length: 101 }, () => newId()),
        ),
      ).rejects.toBeInstanceOf(AuthorizationModelValidationError);
      await expect(stateModule.readUserAuthorizationStatesByIds(crowi, [a._id, a._id])).rejects.toBeInstanceOf(AuthorizationModelValidationError);
      const expired = { deadline: Date.now() - 1, maxTimeMS: 1000 };
      await expect(stateModule.readUserAuthorizationStatesByIds(crowi, [a._id], expired)).rejects.toBeInstanceOf(AuthorizationReadBudgetExceededError);
      await expect(stateModule.readUserAuthorizationState(crowi, a._id, expired)).rejects.toBeInstanceOf(AuthorizationReadBudgetExceededError);
      await expect(roleModule.readActiveRoles(crowi, {}, expired)).rejects.toBeInstanceOf(AuthorizationReadBudgetExceededError);
      await expect(roleModule.readActiveRoles(crowi, {}, { deadline: Date.now() + 60_000, maxTimeMS: 1000 })).resolves.toMatchObject({ next: null });
    });
  });
});
