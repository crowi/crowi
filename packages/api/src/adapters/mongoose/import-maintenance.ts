/** What a maintenance process needs around an import run: its ports, the Page write boundary and which target it is on. */
import { realpath } from 'node:fs/promises';
import { loadCrowiConfigFile } from '@crowi/runner';
import mongoose, { Types } from 'mongoose';
import { createImportReadChecks } from 'src/adapters/mongoose/import-finish-checks';
import Crowi from 'src/crowi';
import { isObjectId } from 'src/models/authorization-model-support';
import { objectIdHex } from 'src/models/page-access-canonical';
import { chunked } from 'src/models/page-list-read-filter';
import { isPageWriteBoundaryClosed, isPageWriteBoundaryViewInstalled, setPageWriteBoundaryMode } from 'src/models/page-write-boundary';
import { createImportAccessTargetReader } from 'src/repository/mongoose/import-access-target-repository';
import { createImportAttachmentRepository } from 'src/repository/mongoose/import-attachment-repository';
import { createImportOrderedHistoryRepository } from 'src/repository/mongoose/import-ordered-history-repository';
import { createImportPageCreationRepository } from 'src/repository/mongoose/import-page-creation-repository';
import { createImportPeopleRolesRepository } from 'src/repository/mongoose/import-people-roles-repository';
import { createImportPlanTargetReader } from 'src/repository/mongoose/import-plan-target-repository';
import { prepareImportReadContext } from 'src/repository/mongoose/import-read-context';
import { assertImportRunIndexes, createImportRunRepository } from 'src/repository/mongoose/import-run-repository';
import type { AccessActorFact, AccessPolicyFact, AccessRoleFact } from 'src/service/import/access-types';
import type { StoredAccessFacts, StoredAccessPage } from 'src/service/import/access-verification';
import { parseAttachmentContributions, planImportAttachments } from 'src/service/import/attachment-preparation';
import { bodyProvider } from 'src/service/import/body-provider';
import { openImportRecordIndex } from 'src/service/import/import-record-index';
import { buildImportSessionProjections, cachingRoleUses, createImportWorkingCharge, projectImportSteps } from 'src/service/import/import-run-steps';
import type { ImportRunContext, ImportRunReadContext } from 'src/service/import/maintenance';
import { createImportAccessProvider } from 'src/service/import/plan-access';
import { digestImportPlan, ImportPlanError } from 'src/service/import/plan-file';
import type { ImportPlan, ImportPlanProviders, TargetId } from 'src/service/import/plan-types';
import { getActivationSnapshot } from 'src/service/page-access/activation-snapshot';
import { runBacklinkRebuild } from 'src/util/rebuild-backlink';

export const createImportRunReadContext = (crowi: Crowi): ImportRunReadContext => ({ runs: createImportRunRepository(crowi) });

/** The providers that plan and re-check an import; they only read. */
export const createImportPlanProviders = (crowi: Crowi, options: Readonly<{ signal?: AbortSignal }> = {}): ImportPlanProviders => ({
  access: createImportAccessProvider({ reader: createImportAccessTargetReader(crowi, options) }),
  attachments: { plan: planImportAttachments, parse: parseAttachmentContributions },
  bodies: bodyProvider,
});

/** Stops every generic Page write of this process. Without the model authority it refuses and leaves the mode alone. */
export function closeImportPageWriteBoundary(crowi: Crowi): void {
  const refuse = () => new ImportPlanError('target-not-ready', 'activation');
  try {
    if (getActivationSnapshot(crowi).arms['model-authority'] !== true) throw refuse();
    setPageWriteBoundaryMode(crowi, 'closed');
    if (!isPageWriteBoundaryClosed(crowi) || !isPageWriteBoundaryViewInstalled(crowi)) throw refuse();
  } catch (err) {
    throw err instanceof ImportPlanError ? err : refuse();
  }
}

/**
 * What tells one target from another, for the operator to compare before confirming. It connects to nothing, and the
 * URI, its hosts and its credentials never leave this function.
 */
export async function readImportTargetIdentification(input: {
  rootDir: string;
  projectDir: string;
  env: NodeJS.ProcessEnv;
}): Promise<{ projectDir: string; databaseName: string; storageDriver: string }> {
  try {
    const projectDir = await realpath(input.projectDir);
    const { mongoUri } = new Crowi(input.rootDir, input.env);
    // The same parser the connection uses, so a URI without a database name reads as the database it would open.
    const databaseName = new mongoose.mongo.MongoClient(mongoUri).db().databaseName;
    const { storage } = await loadCrowiConfigFile(projectDir);
    return { projectDir, databaseName, storageDriver: storage.driver };
  } catch {
    throw new ImportPlanError('target-not-ready', 'read-failure');
  }
}

const PAGE_CHUNK = 200;

async function collect<T>(source: AsyncIterable<T>): Promise<T[]> {
  const items: T[] = [];
  for await (const item of source) items.push(item);
  return items;
}

/** Every account, Role, policy and Page pointer the access of the plan is compared with, read from the primary. */
export async function collectStoredImportAccessFacts(crowi: Crowi, plan: Readonly<ImportPlan>): Promise<StoredAccessFacts> {
  const reader = createImportAccessTargetReader(crowi);
  const actors: AccessActorFact[] = await collect(reader.readAccessActors());
  const roles: AccessRoleFact[] = await collect(reader.readAccessRoles());
  const policies = new Map<TargetId, AccessPolicyFact>();
  const policyOf = async (policyId: TargetId): Promise<AccessPolicyFact> => {
    let policy = policies.get(policyId);
    if (!policy) {
      policy = await reader.readAccessPolicy(policyId);
      policies.set(policyId, policy);
    }
    return policy;
  };
  for (const { policyId } of plan.permissions.value.explicitPolicies) await policyOf(policyId);

  const pointers = new Map<TargetId, TargetId>();
  for (const chunk of chunked(plan.pages, PAGE_CHUNK)) {
    const rows = await crowi
      .model('Page')
      .collection.find(
        { _id: { $in: chunk.map((page) => new Types.ObjectId(page.pageId)) } },
        { projection: { effectiveAccessPolicyId: 1 }, readPreference: 'primary' },
      )
      .toArray();
    for (const row of rows) {
      if (isObjectId(row.effectiveAccessPolicyId)) pointers.set(objectIdHex(row._id as Types.ObjectId), objectIdHex(row.effectiveAccessPolicyId));
    }
  }

  const pages: StoredAccessPage[] = [];
  for (const { ref, pageId } of plan.pages) {
    const policyId = pointers.get(pageId);
    // A Page without a pointer is left out, which the comparison reports as missing.
    if (!policyId) continue;
    const policy = await policyOf(policyId);
    pages.push({ ref, pageId, policyId, own: policy.anchorPageId === pageId, anchorPageId: policy.anchorPageId });
  }
  return { actors, roles, policies: [...policies.values()], pages };
}

export type ImportRunContextOptions = Readonly<{
  buildVersion: string;
  configuredStorageDriver: string;
  configuredSearchDriver: string;
  stoppedWritersConfirmed: boolean;
}>;

const notConfirmed = () => new ImportPlanError('target-not-ready', 'writers-not-stopped');

/** The ports of a run on a booted Crowi. It closes the generic Page write boundary before it returns. */
export function composeImportRunContext(crowi: Crowi, options: ImportRunContextOptions): ImportRunContext {
  const { buildVersion, configuredStorageDriver, configuredSearchDriver, stoppedWritersConfirmed } = options;
  if (stoppedWritersConfirmed !== true) throw notConfirmed();
  const bytes = Buffer.byteLength(buildVersion, 'utf8');
  if (bytes < 1 || bytes > 256) throw new ImportPlanError('target-not-ready', 'build');

  const target = createImportPlanTargetReader(crowi, { buildVersion, configuredStorageDriver, configuredSearchDriver });
  const people = createImportPeopleRolesRepository(crowi);
  const { storeIdentity } = people;
  const context: ImportRunContext = {
    runs: createImportRunRepository(crowi),
    assertRunIndexes: () => assertImportRunIndexes(crowi),
    target,
    providers: createImportPlanProviders(crowi),
    buildVersion,
    storageRegistered: crowi.getPlugins().active.storage !== null,
    storeIdentity,
    async openSession(plan, bundle, assertClaim, stopSignal) {
      const charge = createImportWorkingCharge();
      const steps = projectImportSteps(plan, charge);
      const records = await openImportRecordIndex(bundle, charge);
      const projections = buildImportSessionProjections({ plan, steps, records, manifestSource: bundle.manifest.source, target });
      return {
        plan,
        target,
        stopSignal,
        collectStoredImportAccessFacts: () => collectStoredImportAccessFacts(crowi, plan),
        authorityInput: {
          ...projections,
          storeIdentity,
          repository: cachingRoleUses(people),
          planDigest: digestImportPlan(plan),
          runId: plan.runId,
          executionAt: plan.executionAt,
          assertClaim,
          attachmentRepository: createImportAttachmentRepository(crowi, storeIdentity),
          bundle,
          upload: plan.target.upload,
          tmpDir: crowi.tmpDir,
          pageCreationRepository: createImportPageCreationRepository(crowi, storeIdentity),
          orderedHistoryRepository: createImportOrderedHistoryRepository(crowi, storeIdentity),
        },
      };
    },
    stoppedWritersConfirmed: true,
    openFinishChecks: ({ plan, stopSignal, charge }) => ({
      ...createImportReadChecks({ crowi, plan, configuredSearchDriver, stopSignal, charge }),
      rebuildBacklinks: (backlinkOptions) => runBacklinkRebuild(crowi, backlinkOptions),
    }),
  };
  closeImportPageWriteBoundary(crowi);
  return Object.freeze(context);
}

/**
 * The context of a run in a process of its own, started in the runner project directory so that a relative storage
 * directory resolves as it does for the server.
 */
export async function createImportRunContext(input: {
  rootDir: string;
  projectDir: string;
  env: NodeJS.ProcessEnv;
  buildVersion: string;
  stoppedWritersConfirmed: boolean;
}): Promise<{ context: ImportRunContext; close: () => Promise<void> }> {
  const { rootDir, projectDir, env, buildVersion, stoppedWritersConfirmed } = input;
  if (stoppedWritersConfirmed !== true) throw notConfirmed();
  const { crowi, configuredStorageDriver, configuredSearchDriver } = await prepareImportReadContext({
    rootDir,
    projectDir,
    env,
    registerTargetStorage: true,
    registerTargetSearch: true,
  });
  try {
    const context = composeImportRunContext(crowi, { buildVersion, configuredStorageDriver, configuredSearchDriver, stoppedWritersConfirmed });
    return { context, close: () => crowi.teardownForCli() };
  } catch (err) {
    await crowi.teardownForCli();
    throw err;
  }
}
