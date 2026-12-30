/** A data import's creation as a test issues it: planned values and a prepared seed, with the caller's checks as spies. */
import { Types } from 'mongoose';
import { canonicalJson, sha256Hex } from 'src/models/authorization-model-support';
import { canonicalizeBindings, type LowercaseObjectIdHex } from 'src/models/page-access-canonical';
import { prepareImportedPageCreation } from 'src/models/page';
import type { PreparedImportedRevision } from 'src/service/import/body-preparation';
import { resolveNearestAnchor } from 'src/service/page-access/anchor-resolver';
import { ensureCreationGenesisPolicy, type GenesisPolicyInput } from 'src/service/page-access/creation-genesis-policy';
import { finishHierarchyCreation } from 'src/service/page-access/hierarchy-creation';
import { issueImportCreationContext, type ImportCreationValues, type PlannedCreationScope } from 'src/service/page-access/import-creation';
import { validatePageAccessBindings, type UnvalidatedBinding } from 'src/service/page-access/policy-bindings';
import { hexOf, newId } from './authorization-fixtures';
import { crowi } from './setup';

export const IMPORTED_BODY = 'imported secret zanzibar';

export async function parentScopeOf(path: string): Promise<PlannedCreationScope> {
  const parent = await resolveNearestAnchor(crowi, path);
  if (parent.kind !== 'ok') throw new Error('no parent scope');
  const { anchorPageId, policy, manifestDigest } = parent.anchor;
  return {
    anchorPageId: anchorPageId ? hexOf(anchorPageId) : null,
    policyId: hexOf(policy._id),
    headRevision: policy.headRevision as string,
    authorizationEpoch: policy.authorizationEpoch,
    manifestDigest: manifestDigest as string,
  };
}

export interface PlanOptions {
  path: string;
  creatorId: Types.ObjectId;
  authorId?: Types.ObjectId;
  /** Own bindings give the Page its own policy; without them it inherits the parent's. */
  own?: readonly UnvalidatedBinding[];
  managerlessConfirmed?: boolean;
  dateKnown?: boolean;
}

export async function planImport(options: PlanOptions) {
  const parentScope = await parentScopeOf(options.path);
  const validated = options.own ? await validatePageAccessBindings(crowi, options.own) : null;
  if (validated && validated.kind !== 'ok') throw new Error('bindings rejected');
  const canonical = validated ? canonicalizeBindings(validated.bindings) : null;
  const authorId = hexOf(options.authorId ?? options.creatorId);
  const values: ImportCreationValues = {
    runId: hexOf(newId()),
    stepIndex: 3,
    planDigest: sha256Hex('plan'),
    creationKey: `page:${options.path}`,
    pageId: hexOf(newId()),
    creationId: hexOf(newId()),
    seedRevisionId: hexOf(newId()),
    seedStageId: hexOf(newId()),
    requestedPath: options.path,
    creatorId: hexOf(options.creatorId),
    authorId,
    createdAt: '2019-04-05T06:07:08.009Z',
    seedCreatedAt: '2031-01-02T03:04:05.006Z',
    parentScope,
    policy: canonical
      ? {
          kind: 'own',
          allocation: {
            pageRef: 'helper/root',
            policyId: hexOf(newId()),
            headRevision: hexOf(newId()),
            manifestId: hexOf(newId()),
            operationId: hexOf(newId()),
            idempotencyKey: 'import-genesis',
          },
          bindings: canonical.sorted,
          digest: canonical.digest,
          managerlessConfirmed: options.managerlessConfirmed ?? false,
        }
      : { kind: 'inherit', scope: parentScope },
  };
  const prepared = {
    ref: 'helper/revision/root',
    revisionId: values.seedRevisionId,
    pageRef: 'helper/root',
    path: options.path,
    authorId,
    createdAt: values.seedCreatedAt,
    dateKnown: options.dateKnown ?? true,
    parentRevisionId: null,
    sequence: 1,
    body: IMPORTED_BODY,
    format: 'markdown',
    contentType: 'markdown',
    type: 'snapshot',
    meta: { toc: [], wikiLinks: [], mentions: [], codeBlockLanguages: [], rawSpaceLinks: [], relativeLinks: [] },
    viewableHeadingAnchors: [],
    sourceBodyDigest: sha256Hex(canonicalJson(IMPORTED_BODY)),
    bodyConversion: 'unchanged',
    links: [],
    contribution: {},
  } as unknown as PreparedImportedRevision;
  const assertLive = jest.fn(async () => undefined);
  const confirmPublication = jest.fn(async () => true);
  const context = issueImportCreationContext(crowi, { values, assertLive, confirmPublication });
  const pageId = new Types.ObjectId(values.pageId);

  const genesisInput = (): GenesisPolicyInput => {
    if (values.policy.kind !== 'own' || !validated) throw new Error('not an own plan');
    const { allocation, digest, managerlessConfirmed } = values.policy;
    return {
      pageId,
      policyId: new Types.ObjectId(allocation.policyId),
      headRevision: allocation.headRevision as LowercaseObjectIdHex,
      ownerOperationId: new Types.ObjectId(allocation.operationId),
      manifestId: new Types.ObjectId(allocation.manifestId),
      bindings: validated.bindings,
      publisher: 'system',
      confirmation: managerlessConfirmed ? { destructive: true, digest, reason: 'no-actionable-manager' } : { destructive: false },
    };
  };
  const importContext = { kind: 'import', command: 'import.page.create', importContext: context } as const;

  return {
    values,
    prepared,
    context,
    pageId,
    assertLive,
    confirmPublication,
    genesisInput,
    prepare: () => prepareImportedPageCreation(crowi, context, prepared),
    genesis: (input: GenesisPolicyInput = genesisInput()) => ensureCreationGenesisPolicy(crowi, importContext, input),
    publish: () => finishHierarchyCreation(crowi, { pageId, requester: { kind: 'import', importContext: context } }),
  };
}
