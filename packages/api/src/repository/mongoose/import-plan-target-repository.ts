/**
 * The read-only Mongoose side of the data import planner's view of the target wiki. Every read goes to the primary,
 * authorization collections are read through their owner modules, and nothing here writes, creates a collection or
 * builds an index.
 */
import { classifyArtifactPagePath, UPLOAD_ALLOWED_MIME } from '@crowi/api-contract';
import { canonicalJson, type JsonValue, sha256Hex } from '@crowi/import-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { createRegistry } from 'src/migration/registry';
import { MigrationRunner } from 'src/migration/runner';
import { type CutoverState, hasActivationRow, isBornModelCutover, readActivationAndCutover } from 'src/models/authorization-activation-state';
import { readAuthorizationAuditEventByOperationId } from 'src/models/authorization-audit-event';
import { AuthorizationModelError, AuthorizationModelOperationalError, isRecord } from 'src/models/authorization-model-support';
import { readAuthorizationOperationByIdentity, readAuthorizationOperationPrimary } from 'src/models/authorization-operation';
import { readImportInstallationId } from 'src/models/config';
import { USER_HOME_PAGE_PATH } from 'src/models/page';
import { canonicalizeBindings, isLowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { readOccupiedImportManifestIds, readSnapshotManifest } from 'src/models/page-access-snapshot-manifest';
import { chunked } from 'src/models/page-list-read-filter';
import { readImportPointerGate } from 'src/models/pointer-operation-gate';
import { normalizeImportRoleCandidate, readImportEveryoneHealth, readImportRolePlanFacts } from 'src/models/role';
import { readImportRoleMembership } from 'src/models/role-membership';
import { USER_UNIQUE_COLLATION } from 'src/models/user';
import { readImportActorState } from 'src/models/user-authorization-state';
import type {
  AllocatedIdentity,
  AncestorFact,
  ImportPlanTargetReader,
  ImportRunTargetReader,
  RegionOccupant,
} from 'src/repository/import-plan-target-repository';
import { ImportAuthorityError } from 'src/service/import/authority';
import type { ImportRoleUse, PersonIdentity, RoleIdentity } from 'src/service/import/people-roles';
import { ImportPlanError } from 'src/service/import/plan-file';
import type { TargetFacts, TargetId, TargetPolicyHead } from 'src/service/import/plan-types';
import { getActivationSnapshot } from 'src/service/page-access/activation-snapshot';
import { anchorCandidatePaths, isWithinSegment } from 'src/service/page-access/anchor-resolver';
import { inspectCutoverPending, inspectImportResumePending } from 'src/service/page-access/cutover-reconcile';
import { getCutoverSnapshot } from 'src/service/page-access/cutover-state';
import { ImportInstallationIdError } from 'src/util/import-installation-id';
import { decodeLinkPath, getLinkDetectorSettings } from 'src/util/link-detector';
import { createLogger } from 'src/util/logger';
import { resolveUploadMaxBytes } from 'src/util/upload-limit';
import { createImportPeopleRolesRepository } from './import-people-roles-repository';

export type ImportPlanTargetReaderContext = Readonly<{
  buildVersion: string;
  configuredStorageDriver: string | null;
  configuredSearchDriver: string | null;
  signal?: AbortSignal;
}>;

const CHUNK = 200;
const DIGEST_MAX_BYTES = 64 * 1024;

type Row = Record<string, unknown>;

const notReady = (reason: string, field?: string) => new ImportPlanError('target-not-ready', reason, field ? { field } : {});

/** `reason` is what a damaged authorization row means at this step; a failure to read it at all stays `read-failure`. */
async function judged<T>(reason: string, read: () => Promise<T>): Promise<T> {
  try {
    return await read();
  } catch (err) {
    if (err instanceof AuthorizationModelError && !(err instanceof AuthorizationModelOperationalError)) throw notReady(reason);
    throw err;
  }
}

const hexOrNull = (value: unknown): string | null => (value instanceof Types.ObjectId ? objectIdHex(value) : null);
const byteOrder = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));
const jsonDigest = (value: JsonValue): string => sha256Hex(canonicalJson(value, DIGEST_MAX_BYTES));
const iso = (value: Date | null): string | null => (value ? value.toISOString() : null);

function objectId(value: string): Types.ObjectId {
  if (!isLowercaseObjectIdHex(value)) throw new TypeError('not an ObjectId hex string');
  return new Types.ObjectId(value);
}

// ---------------------------------------------------------------------------------------------
// Readiness
// ---------------------------------------------------------------------------------------------

/** The cutover as a JSON value that names no more than the recorded evidence does. */
function cutoverProjection(cutover: CutoverState): JsonValue {
  const { evidence } = cutover;
  return {
    mode: cutover.mode,
    version: cutover.version,
    evidence: evidence
      ? {
          runId: evidence.runId,
          complete: evidence.complete,
          frozenVersion: evidence.frozenVersion,
          source: {
            startedAt: evidence.source.startedAt.toISOString(),
            maxUpdatedAt: iso(evidence.source.maxUpdatedAt),
            pageCount: evidence.source.pageCount,
            aclDigest: evidence.source.aclDigest,
          },
          target: { policyDigest: evidence.target.policyDigest, claimDigest: evidence.target.claimDigest },
          index: evidence.index
            ? {
                kind: evidence.index.kind,
                driverName: evidence.index.driverName,
                pluginName: evidence.index.pluginName,
                generation: evidence.index.generation,
              }
            : null,
          afterIndexZero: evidence.afterIndexZero,
        }
      : null,
  };
}

async function readActivation(crowi: Crowi): Promise<TargetFacts['activation']> {
  return judged('activation', async () => {
    if (!(await hasActivationRow(crowi))) throw notReady('activation');
    const { arms, cutover } = await readActivationAndCutover(crowi);
    const born = isBornModelCutover(cutover);
    const armed = arms['revision-staging'] && arms['page-marker-producers'] && arms['model-authority'];
    if (!armed || cutover.mode !== 'model' || !(born || cutover.evidence?.complete)) throw notReady('activation');

    const snapshotArms = getActivationSnapshot(crowi).arms;
    const snapshot = getCutoverSnapshot(crowi);
    const armsAgree =
      snapshotArms['revision-staging'] === arms['revision-staging'] &&
      snapshotArms['page-marker-producers'] === arms['page-marker-producers'] &&
      snapshotArms['model-authority'] === arms['model-authority'];
    if (!armsAgree || jsonDigest(cutoverProjection(snapshot)) !== jsonDigest(cutoverProjection(cutover))) throw notReady('activation');

    const projection = cutoverProjection(cutover) as { evidence: JsonValue };
    return {
      revisionStaging: true as const,
      pageMarkerProducers: true as const,
      modelAuthority: true as const,
      mode: 'model' as const,
      cutoverVersion: cutover.version,
      evidenceDigest: born || projection.evidence === null ? null : jsonDigest(projection.evidence),
    };
  });
}

async function readInstallationIdentity(crowi: Crowi): Promise<string> {
  let installationId: string | null;
  try {
    installationId = await readImportInstallationId(crowi);
  } catch (err) {
    if (err instanceof ImportInstallationIdError && err.code === 'import-installation-id-invalid') throw notReady('identity');
    throw err;
  }
  if (installationId === null) throw notReady('identity');
  return jsonDigest(['crowi.import.installation.v1', installationId]);
}

/**
 * The head of one policy, refused under `reason` when it has no revision or its digest does not verify. The digest is of
 * what the snapshot stores, as a creation's parent scope records it, also under a user page that follows the default.
 */
async function verifiedTargetHead(crowi: Crowi, head: NonNullable<Awaited<ReturnType<typeof readPolicyByScope>>>, reason: string): Promise<TargetPolicyHead> {
  if (head.headRevision === null || !Number.isSafeInteger(head.authorizationEpoch) || head.authorizationEpoch < 1) throw notReady(reason);
  const { digest } = canonicalizeBindings(await readCurrentPolicyGrants(crowi, head));
  return { policyId: objectIdHex(head._id), headRevision: head.headRevision, epoch: head.authorizationEpoch, digest };
}

async function readRootHead(crowi: Crowi): Promise<TargetPolicyHead> {
  return judged('root', async () => {
    const head = await readPolicyByScope(crowi, { kind: 'root' });
    if (!head) throw notReady('root');
    return verifiedTargetHead(crowi, head, 'root');
  });
}

async function hasPendingMigration(crowi: Crowi): Promise<boolean> {
  const registry = createRegistry();
  const runner = new MigrationRunner(crowi);
  const gating = [...registry.byLayer('boot'), ...registry.byLayer('preflight').filter((def) => !def.explicitOnly && def.severity === 'blocking')];
  for (const def of gating) {
    if (await runner.isPending(def)) return true;
  }
  return false;
}

/** An http(s) origin with no userinfo, query, fragment or path, or `null`. */
function safeOrigin(raw: string): string | null {
  if (/[?#@]/.test(raw)) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.pathname === '/' ? url.origin : null;
  } catch {
    return null;
  }
}

const sortedUnique = (values: readonly string[]): string[] => [...new Set(values)].sort(byteOrder);

function readOrigins(crowi: Crowi, operatorOrigins: readonly string[]): Pick<TargetFacts, 'origins' | 'originInputs'> {
  const operator = operatorOrigins.map((raw) => {
    const origin = safeOrigin(raw);
    if (origin === null) throw new ImportPlanError('mapping-invalid', 'origin', { field: 'targetOrigins' });
    return origin;
  });

  const federated = crowi.getFederatedAuthPublicUrls();
  const artifact = crowi.getArtifactDeliveryEnv();
  const backlink = getLinkDetectorSettings(crowi);
  const settings: [string, string | null | undefined][] = [
    ['CLIENT_URL', crowi.getBaseUrl()],
    ['AUTH_PUBLIC_API_URL', federated?.apiUrl],
    ['AUTH_PUBLIC_WEB_URL', federated?.webUrl],
    ['CLIENT_URL', artifact.crowiOrigin],
    ['CROWI_ARTIFACT_ORIGIN', artifact.artifactOrigin],
    ...backlink.origins.map((origin): [string, string] => ['CLIENT_URL', origin]),
  ];
  const configured: string[] = [];
  for (const [field, raw] of settings) {
    if (!raw) continue;
    const origin = safeOrigin(raw);
    if (origin === null) throw notReady('origin', field);
    configured.push(origin);
  }

  return {
    origins: sortedUnique([...operator, ...configured]),
    originInputs: {
      operator: sortedUnique(operator),
      configured: sortedUnique(configured),
      backlinkOrigins: backlink.origins,
      loopbackInternal: backlink.includeLoopback,
    },
  };
}

type GateState = Pick<TargetFacts, 'identity' | 'activation' | 'root' | 'everyoneId' | 'gateEpoch'>;

/** The state every check of the target starts with, ending at the pointer gate. */
async function readGateState(crowi: Crowi, context: ImportPlanTargetReaderContext): Promise<GateState> {
  const check = () => context.signal?.throwIfAborted();
  check();
  const identity = await readInstallationIdentity(crowi);
  check();
  const activation = await readActivation(crowi);
  check();
  const root = await readRootHead(crowi);
  check();
  const everyoneId = await readImportEveryoneHealth(crowi);
  if (everyoneId === null) throw notReady('everyone');
  check();
  const gate = await judged('gate', () => readImportPointerGate(crowi));
  if (gate.operationId !== null) throw notReady('gate');
  check();
  return { identity, activation, root, everyoneId, gateEpoch: gate.epoch };
}

function completeTargetFacts(crowi: Crowi, context: ImportPlanTargetReaderContext, state: GateState, operatorOrigins: readonly string[]): TargetFacts {
  return {
    ...state,
    buildVersion: context.buildVersion,
    ...readOrigins(crowi, operatorOrigins),
    upload: {
      maxBytes: resolveUploadMaxBytes(crowi.getEnv().CROWI_UPLOAD_MAX_BYTES, () => createLogger('crowi:service:import').warn('upload-max-bytes-clamped')),
      allowedMime: [...UPLOAD_ALLOWED_MIME],
    },
    storage: context.configuredStorageDriver ? { driverName: context.configuredStorageDriver } : null,
    search: context.configuredSearchDriver ? { driverName: context.configuredSearchDriver } : null,
    ancestors: [],
  };
}

async function assertNoPendingMigration(crowi: Crowi): Promise<void> {
  if (await hasPendingMigration(crowi)) throw notReady('migration');
}

async function readTargetFacts(crowi: Crowi, context: ImportPlanTargetReaderContext, operatorOrigins: readonly string[]): Promise<TargetFacts> {
  const state = await readGateState(crowi, context);
  if ((await inspectCutoverPending(crowi)).total > 0) throw notReady('pending');
  context.signal?.throwIfAborted();
  await assertNoPendingMigration(crowi);
  context.signal?.throwIfAborted();
  return completeTargetFacts(crowi, context, state, operatorOrigins);
}

// ---------------------------------------------------------------------------------------------
// Pages
// ---------------------------------------------------------------------------------------------

const OCCUPANT_PROJECTION = {
  path: 1,
  authorizationPath: 1,
  status: 1,
  redirectTo: 1,
  'creationReceipt.state': 1,
  'creationReceipt.requestedPath': 1,
  'accessPolicyTransition.operationId': 1,
};

const requestedPathOf = (row: Row): unknown => (isRecord(row.creationReceipt) ? row.creationReceipt.requestedPath : undefined);

/** The stored form of one value, its NFC form, and its link-decoded NFC form. A trashed path is also the path it restores to. */
function pathForms(value: unknown, revertTrashed: (path: string) => string): string[] {
  if (typeof value !== 'string') return [];
  const forms: string[] = [];
  for (const form of [value, value.normalize('NFC'), decodeLinkPath(value)?.normalize('NFC')]) {
    if (form === undefined) continue;
    forms.push(form);
    if (form.startsWith('/trash/')) forms.push(revertTrashed(form));
  }
  return forms;
}

/**
 * Whether a row holds a target path: by `path`, by `authorizationPath`, or by the requested path of a creation still
 * prepared. A published or cancelled receipt only records where a page was first asked for.
 */
function holdsPath(row: Row, revertTrashed: (path: string) => string, isTarget: (path: string) => boolean): boolean {
  // The top page follows the root policy and is never part of an import.
  if (row.path === '/') return false;
  const prepared = isRecord(row.creationReceipt) && row.creationReceipt.state === 'prepared';
  return [row.path, row.authorizationPath, prepared ? requestedPathOf(row) : undefined].some((value) => pathForms(value, revertTrashed).some(isTarget));
}

/** `value` when absent or a string; a stored value of any other type refuses the row. */
function optionalString(value: unknown, reason: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw notReady(reason);
  return value;
}

function optionalId(value: unknown, reason: string): string | null {
  if (value === undefined || value === null) return null;
  if (!(value instanceof Types.ObjectId)) throw notReady(reason);
  return objectIdHex(value);
}

function toOccupant(row: Row, reason: string): RegionOccupant {
  const { creationReceipt, accessPolicyTransition } = row;
  if (typeof row.path !== 'string') throw notReady(reason);
  for (const nested of [creationReceipt, accessPolicyTransition]) {
    if (nested !== undefined && nested !== null && !isRecord(nested)) throw notReady(reason);
  }
  const id = hexOrNull(row._id);
  if (id === null) throw notReady(reason);
  return {
    id,
    path: row.path,
    authorizationPath: optionalString(row.authorizationPath, reason),
    status: optionalString(row.status, reason),
    redirectTo: optionalString(row.redirectTo, reason),
    requestedPath: optionalString(requestedPathOf(row), reason),
    transitionOwner: optionalId(isRecord(accessPolicyTransition) ? accessPolicyTransition.operationId : undefined, reason),
  };
}

/** One projected cursor over every Page: an occupant of the region is found by any of the paths it is known under. */
async function* scanImportRegion(crowi: Crowi, prefix: string, signal?: AbortSignal): AsyncIterable<RegionOccupant> {
  const Page = crowi.model('Page');
  const revert = (path: string): string => Page.getRevertDeletedPageName(path);
  const region = prefix.normalize('NFC');
  signal?.throwIfAborted();
  const cursor = Page.collection.find({}, { projection: OCCUPANT_PROJECTION, readPreference: 'primary' });
  try {
    for await (const row of cursor as unknown as AsyncIterable<Row>) {
      signal?.throwIfAborted();
      if (holdsPath(row, revert, (form) => isWithinSegment(form, region))) yield toOccupant(row, 'read-failure');
    }
  } finally {
    await cursor.close();
  }
}

/** The stored spellings of a path that an index can be asked for. */
function storedSpellings(path: string): string[] {
  return [path, path.normalize('NFD'), path.replaceAll(' ', '+')].flatMap((spelling) => [spelling, `/trash${spelling}`]);
}

async function readImportPathOccupants(crowi: Crowi, paths: readonly string[], signal?: AbortSignal): Promise<RegionOccupant[]> {
  const Page = crowi.model('Page');
  const revert = (path: string): string => Page.getRevertDeletedPageName(path);
  const targets = new Set(paths.map((path) => path.normalize('NFC')));
  const occupants = new Map<string, RegionOccupant>();
  for (const chunk of chunked([...new Set(paths.flatMap(storedSpellings))], CHUNK)) {
    signal?.throwIfAborted();
    const rows = (await Page.collection
      .find(
        {
          $or: [
            { path: { $in: chunk } },
            { authorizationPath: { $in: chunk } },
            { 'creationReceipt.state': 'prepared', 'creationReceipt.requestedPath': { $in: chunk } },
          ],
        },
        { projection: OCCUPANT_PROJECTION, readPreference: 'primary' },
      )
      .toArray()) as unknown as Row[];
    for (const row of rows) {
      if (!holdsPath(row, revert, (form) => targets.has(form))) continue;
      const occupant = toOccupant(row, 'read-failure');
      occupants.set(occupant.id, occupant);
    }
  }
  return [...occupants.values()];
}

async function readOwnedHead(crowi: Crowi, pageId: string): Promise<TargetPolicyHead | null> {
  return judged('ancestor', async () => {
    const head = await readPolicyByScope(crowi, { kind: 'page', anchorPageId: objectId(pageId) });
    return head ? verifiedTargetHead(crowi, head, 'ancestor') : null;
  });
}

/** Only the named ancestors are read, by exact path, so the pages next to them are never visited. */
async function readImportAncestors(crowi: Crowi, paths: readonly string[], signal?: AbortSignal): Promise<AncestorFact[]> {
  const candidates = [...new Set(paths.flatMap((path) => anchorCandidatePaths(path)))];
  const facts: AncestorFact[] = [];
  for (const chunk of chunked(candidates, CHUNK)) {
    signal?.throwIfAborted();
    const rows = (await crowi
      .model('Page')
      .collection.find(
        { path: { $in: chunk } },
        {
          // The nested documents whole, so that one stored as something else is seen rather than projected away.
          projection: {
            path: 1,
            authorizationPath: 1,
            status: 1,
            redirectTo: 1,
            creationReceipt: 1,
            accessPolicyTransition: 1,
            revision: 1,
            currentRevision: 1,
            accessGeneration: 1,
            effectiveAccessPolicyId: 1,
          },
          readPreference: 'primary',
        },
      )
      .toArray()) as unknown as Row[];
    for (const row of rows) {
      signal?.throwIfAborted();
      const occupant = toOccupant(row, 'ancestor');
      const generation = row.accessGeneration ?? null;
      if (generation !== null && !Number.isSafeInteger(generation)) throw notReady('ancestor');
      facts.push({
        ...occupant,
        revision: optionalId(row.revision, 'ancestor'),
        currentRevision: optionalId(row.currentRevision, 'ancestor'),
        accessGeneration: generation as number | null,
        effectiveAccessPolicyId: optionalId(row.effectiveAccessPolicyId, 'ancestor'),
        ownedPolicy: await readOwnedHead(crowi, occupant.id),
      });
    }
  }
  return facts.sort((a, b) => byteOrder(a.path, b.path));
}

// ---------------------------------------------------------------------------------------------
// People and Roles
// ---------------------------------------------------------------------------------------------

async function readPeople(
  crowi: Crowi,
  input: { ids: readonly TargetId[]; usernames: readonly string[]; emails: readonly string[] },
  signal?: AbortSignal,
): ReturnType<ImportPlanTargetReader['readPeople']> {
  const User = crowi.model('User');
  const users = User.collection;
  const people: PersonIdentity[] = [];
  const ineligibleIds: TargetId[] = [];
  for (const chunk of chunked([...new Set(input.ids)], CHUNK)) {
    signal?.throwIfAborted();
    const rows = (await users
      .find({ _id: { $in: chunk.map(objectId) } }, { projection: { username: 1, name: 1, email: 1, status: 1, admin: 1 }, readPreference: 'primary' })
      .toArray()) as unknown as Row[];
    for (const row of rows) {
      const userId = hexOrNull(row._id) as string;
      if (row.status !== User.STATUS_ACTIVE && row.status !== User.STATUS_SUSPENDED) {
        ineligibleIds.push(userId);
        continue;
      }
      // The same mapping the step executor compares a mapped person with.
      people.push({
        userId,
        username: typeof row.username === 'string' ? row.username : '',
        name: typeof row.name === 'string' ? row.name : '',
        email: typeof row.email === 'string' ? row.email : '',
        status: row.status,
        admin: row.admin === true,
      });
    }
  }

  const conflicts = async (field: 'username' | 'email', values: readonly string[]) => {
    const found: { value: string; userIds: TargetId[] }[] = [];
    const options = { collation: USER_UNIQUE_COLLATION, projection: { _id: 1 }, readPreference: 'primary' as const };
    for (const chunk of chunked([...new Set(values)], CHUNK)) {
      signal?.throwIfAborted();
      if ((await users.findOne({ [field]: { $in: chunk } }, options)) === null) continue;
      // The database, not this process, decides which value a row matches.
      for (const value of chunk) {
        signal?.throwIfAborted();
        const rows = await users.find({ [field]: value }, options).toArray();
        if (rows.length > 0) found.push({ value, userIds: rows.map((row) => objectIdHex(row._id as Types.ObjectId)).sort() });
      }
    }
    return found;
  };

  return {
    people,
    ineligibleIds,
    usernameConflicts: await conflicts('username', input.usernames),
    emailConflicts: await conflicts('email', input.emails),
  };
}

async function readRoles(
  crowi: Crowi,
  input: { ids: readonly TargetId[]; names: readonly string[] },
  signal?: AbortSignal,
): ReturnType<ImportPlanTargetReader['readRoles']> {
  signal?.throwIfAborted();
  const facts = await readImportRolePlanFacts(crowi, input);
  const invalid = new Set(facts.invalidRoleIds);
  const repository = createImportPeopleRolesRepository(crowi);
  const roles: RoleIdentity[] = [];
  for (const roleId of new Set(input.ids)) {
    signal?.throwIfAborted();
    if (invalid.has(roleId)) continue;
    const role = await repository.readRole(roleId);
    if (!role) continue;
    if (role.status !== 'active' || role.membership !== 'explicit' || role.ownership !== 'unowned' || role.adminWriteBusy) {
      invalid.add(roleId);
      continue;
    }
    roles.push({
      roleId,
      stateRevision: role.stateRevision,
      displayName: role.displayName,
      normalizedName: role.normalizedName,
      description: role.description,
      color: role.color,
      order: role.order,
      membership: 'explicit',
      protected: role.protected,
    });
  }
  return {
    roles,
    invalidRoleIds: [...invalid].sort(),
    occupiedNormalizedNames: facts.occupiedNormalizedNames,
    activeCount: facts.activeCount,
  };
}

async function readActorRoles(
  crowi: Crowi,
  userId: TargetId,
  roleIds: readonly TargetId[],
  signal?: AbortSignal,
): ReturnType<ImportPlanTargetReader['readActorRoles']> {
  signal?.throwIfAborted();
  const user = objectId(userId);
  const actor = await readImportActorState(crowi, user);
  const relations: Awaited<ReturnType<ImportPlanTargetReader['readActorRoles']>>['relations'] = [];
  for (const roleId of roleIds) {
    signal?.throwIfAborted();
    const relation = await readImportRoleMembership(crowi, { roleId: objectId(roleId), userId: user });
    relations.push({
      roleId,
      value: relation ? { present: relation.present, actorGeneration: relation.actorGeneration, createdAt: relation.createdAt.toISOString() } : null,
    });
  }
  return {
    actor: { generation: actor.generation, roleIds: actor.roleIds.map(objectIdHex).sort(), createdAt: iso(actor.createdAt) },
    relations,
  };
}

async function readAnchorPaths(crowi: Crowi, uses: readonly ImportRoleUse[]): Promise<Map<string, unknown>> {
  const ids = [...new Set(uses.flatMap((use) => (use.anchorPageId ? [use.anchorPageId] : [])))];
  if (ids.length === 0) return new Map();
  const rows = (await crowi
    .model('Page')
    .collection.find({ _id: { $in: ids.map(objectId) } }, { projection: { path: 1 }, readPreference: 'primary' })
    .toArray()) as unknown as Row[];
  return new Map(rows.map((row) => [hexOrNull(row._id) as string, row.path]));
}

async function* readMappedRoleUses(crowi: Crowi, roleId: TargetId, signal?: AbortSignal): AsyncIterable<ImportRoleUse & { path: string }> {
  const withPaths = async (uses: readonly ImportRoleUse[]) => {
    const paths = await readAnchorPaths(crowi, uses);
    return uses.map((use) => {
      // A permanently deleted page leaves its policy behind, which then has no anchor any more.
      if (use.anchorPageId === null || !paths.has(use.anchorPageId)) return { ...use, path: '/' };
      const path = paths.get(use.anchorPageId);
      if (typeof path !== 'string') throw notReady('read-failure');
      return { ...use, path };
    });
  };
  let batch: ImportRoleUse[] = [];
  signal?.throwIfAborted();
  for await (const use of createImportPeopleRolesRepository(crowi).readMappedRoleUses(roleId)) {
    signal?.throwIfAborted();
    batch.push(use);
    if (batch.length === CHUNK) {
      yield* await withPaths(batch);
      batch = [];
    }
  }
  yield* await withPaths(batch);
}

// ---------------------------------------------------------------------------------------------
// Allocated ids
// ---------------------------------------------------------------------------------------------

const valueAt = (row: unknown, path: string): unknown => path.split('.').reduce((value, key) => (isRecord(value) ? value[key] : undefined), row);
const storedKey = (value: unknown): string | null => (value instanceof Types.ObjectId ? objectIdHex(value) : typeof value === 'string' ? value : null);

type FieldQuery = Readonly<{ kind: AllocatedIdentity['kind']; field: string; objectId: boolean }>;

const COLLECTION_QUERIES: readonly (FieldQuery & { model: 'User' | 'Page' | 'Attachment' | 'PageHistoryEvent' | 'PageHistoryOperation' })[] = [
  { kind: 'user', model: 'User', field: '_id', objectId: true },
  { kind: 'page', model: 'Page', field: '_id', objectId: true },
  { kind: 'attachment', model: 'Attachment', field: '_id', objectId: true },
  { kind: 'history-operation', model: 'Page', field: 'pendingHistoryEntry.operationId', objectId: false },
  { kind: 'history-operation', model: 'PageHistoryEvent', field: 'operationId', objectId: false },
  { kind: 'history-operation', model: 'PageHistoryOperation', field: 'operationId', objectId: false },
  { kind: 'history-entry', model: 'Page', field: 'pendingHistoryEntry.entryId', objectId: true },
  { kind: 'history-entry', model: 'PageHistoryEvent', field: '_id', objectId: true },
  { kind: 'creation', model: 'Page', field: 'creationReceipt.creationId', objectId: true },
  { kind: 'stage', model: 'Page', field: 'creationReceipt.seedStageId', objectId: true },
];

const REVISION_QUERIES: readonly FieldQuery[] = [
  { kind: 'revision', field: '_id', objectId: true },
  { kind: 'history-operation', field: 'historyOperationId', objectId: false },
  { kind: 'stage', field: 'authorizationStage.id', objectId: true },
];

async function checkImportAllocatedIds(crowi: Crowi, ids: readonly AllocatedIdentity[], signal?: AbortSignal): Promise<AllocatedIdentity[]> {
  const wanted = new Map<AllocatedIdentity['kind'], Set<string>>();
  for (const { kind, id } of ids) wanted.set(kind, (wanted.get(kind) ?? new Set()).add(id));
  const idsOfKind = (kind: AllocatedIdentity['kind']) => [...(wanted.get(kind) ?? [])];
  const occupied = new Map<AllocatedIdentity['kind'], Set<string>>();
  const mark = (kind: AllocatedIdentity['kind'], values: Iterable<string>) => {
    const found = occupied.get(kind) ?? new Set<string>();
    for (const value of values) found.add(value);
    occupied.set(kind, found);
  };
  const filterOf = (query: FieldQuery, chunk: readonly string[]) => ({ [query.field]: { $in: query.objectId ? chunk.map(objectId) : chunk } });
  const markRows = (query: FieldQuery, rows: readonly unknown[]) => {
    mark(
      query.kind,
      rows.flatMap((row) => storedKey(valueAt(row, query.field)) ?? []),
    );
  };

  for (const query of COLLECTION_QUERIES) {
    for (const chunk of chunked(idsOfKind(query.kind), CHUNK)) {
      signal?.throwIfAborted();
      const rows = await crowi
        .model(query.model)
        .collection.find(filterOf(query, chunk), { projection: { [query.field]: 1 }, readPreference: 'primary' })
        .toArray();
      markRows(query, rows);
    }
  }

  const revisions = crowi.model('Revision').collection;
  for (const query of REVISION_QUERIES) {
    for (const chunk of chunked(idsOfKind(query.kind), CHUNK)) {
      signal?.throwIfAborted();
      const rows = await revisions.find(filterOf(query, chunk), { projection: { [query.field]: 1 }, readPreference: 'primary' }).toArray();
      markRows(query, rows);
    }
  }

  if (wanted.has('role')) {
    signal?.throwIfAborted();
    mark('role', (await readImportRolePlanFacts(crowi, { ids: idsOfKind('role'), names: [] })).occupiedIds);
  }
  if (wanted.has('manifest')) {
    signal?.throwIfAborted();
    mark('manifest', await readOccupiedImportManifestIds(crowi, idsOfKind('manifest').map(objectId)));
  }

  const hits: AllocatedIdentity[] = [];
  for (const identity of ids) {
    if (occupied.get(identity.kind)?.has(identity.id)) {
      hits.push(identity);
      continue;
    }
    signal?.throwIfAborted();
    let taken = false;
    if (identity.kind === 'policy') {
      taken = (await readCurrentPolicy(crowi, objectId(identity.id))) !== null;
    } else if (identity.kind === 'manifest') {
      const { policyRevision } = identity;
      if (!isLowercaseObjectIdHex(policyRevision)) throw new TypeError('not an ObjectId hex string');
      taken = (await readSnapshotManifest(crowi, { policyId: objectId(identity.policyId), policyRevision })) !== null;
    } else if (identity.kind === 'audit-operation' || identity.kind === 'operation') {
      taken =
        (await readAuthorizationOperationPrimary(crowi, objectId(identity.id))) !== null ||
        (await readAuthorizationAuditEventByOperationId(crowi, identity.id)) !== null ||
        (identity.kind === 'operation' && (await readAuthorizationOperationByIdentity(crowi, identity)) !== null);
    }
    if (taken) hits.push(identity);
  }

  return hits;
}

// ---------------------------------------------------------------------------------------------
// The port
// ---------------------------------------------------------------------------------------------

export function createImportPlanTargetReader(crowi: Crowi, context: ImportPlanTargetReaderContext): ImportRunTargetReader {
  if (!crowi.pluginRegistries) throw notReady('auth-registry');
  try {
    getActivationSnapshot(crowi);
    getCutoverSnapshot(crowi);
  } catch {
    throw notReady('activation');
  }
  const { signal } = context;

  /** An abort passes as itself; anything else without a fixed reason is a read failure that carries no detail. */
  const failure = (err: unknown): unknown => {
    if (signal?.aborted && err === signal.reason) return err;
    return err instanceof ImportPlanError ? err : notReady('read-failure');
  };
  const read = async <T>(run: () => Promise<T>): Promise<T> => {
    try {
      return await run();
    } catch (err) {
      throw failure(err);
    }
  };
  async function* stream<T>(run: () => AsyncIterable<T>): AsyncIterable<T> {
    try {
      yield* run();
    } catch (err) {
      throw failure(err);
    }
  }

  const reader: ImportRunTargetReader = {
    readFixedTargetFacts: (operatorOrigins) => read(async () => completeTargetFacts(crowi, context, await readGateState(crowi, context), operatorOrigins)),
    assertNoPendingImportMigration: () => read(() => assertNoPendingMigration(crowi)),
    async assertResumePending(ctx, owned) {
      try {
        signal?.throwIfAborted();
        const { total } = await inspectImportResumePending(crowi, ctx, owned);
        signal?.throwIfAborted();
        if (total > 0) throw notReady('pending');
      } catch (err) {
        // A lost claim is the run's to report, not a read failure of the target.
        if (err instanceof ImportAuthorityError) throw err;
        throw failure(err);
      }
    },
    readPathOccupants: (paths) => read(() => readImportPathOccupants(crowi, paths, signal)),
    readTargetFacts: (operatorOrigins) => read(() => readTargetFacts(crowi, context, operatorOrigins)),
    scanRegion: (prefix) => stream(() => scanImportRegion(crowi, prefix, signal)),
    readAncestors: (paths) => read(() => readImportAncestors(crowi, paths, signal)),
    isCreatablePath: (path) =>
      classifyArtifactPagePath(path) === 'page' && crowi.model('Page').isCreatableName(path) && !new RegExp(USER_HOME_PAGE_PATH.source, 'i').test(path),
    decodePath: decodeLinkPath,
    readPeople: (ids, usernames, emails) => read(() => readPeople(crowi, { ids, usernames, emails }, signal)),
    readRoles: (ids, names) => read(() => readRoles(crowi, { ids, names }, signal)),
    normalizeRoleCandidate: normalizeImportRoleCandidate,
    readActorRoles: (userId, roleIds) => read(() => readActorRoles(crowi, userId, roleIds, signal)),
    readMappedRoleUses: (roleId) => stream(() => readMappedRoleUses(crowi, roleId, signal)),
    checkAllocatedIds: (ids) => read(() => checkImportAllocatedIds(crowi, ids, signal)),
  };
  return Object.freeze(reader);
}
