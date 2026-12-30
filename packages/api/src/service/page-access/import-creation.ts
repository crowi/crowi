import { isDeepStrictEqual } from 'node:util';
import type { Digest } from '@crowi/import-contract';
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import type { CreationImportOwner, CreationReceipt, CreationReceiptScope } from 'src/models/access-components';
import { canonicalJson, sha256Hex } from 'src/models/authorization-model-support';
import type { CanonicalPageAccessBinding } from 'src/models/page-access-canonical';
import { canonicalizeBindings, isLowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import type { PolicyAllocation } from 'src/service/import/plan-types';

/**
 * The values and the liveness checks of a data import's page creation, handed to the creation chain as an opaque value
 * only this module issues. No HTTP, MCP, collab or plugin path can name the issuer, and no receipt can be turned back
 * into a context: a context is issued by the import run that holds the step, never rebuilt from stored rows.
 */

/** The parent scope an imported Page is created under; `anchorPageId: null` is the root policy. */
export type PlannedCreationScope = Readonly<{
  anchorPageId: string | null;
  policyId: string;
  headRevision: string;
  authorizationEpoch: number;
  manifestDigest: Digest;
}>;

export type PlannedCreationPolicy =
  | Readonly<{ kind: 'inherit'; scope: PlannedCreationScope }>
  | Readonly<{
      kind: 'own';
      allocation: PolicyAllocation;
      bindings: readonly CanonicalPageAccessBinding[];
      digest: Digest;
      managerlessConfirmed: boolean;
    }>;

export type ImportCreationValues = Readonly<{
  runId: string;
  stepIndex: number;
  planDigest: string;
  creationKey: string;
  pageId: string;
  creationId: string;
  seedRevisionId: string;
  seedStageId: string;
  requestedPath: string;
  creatorId: string;
  authorId: string;
  createdAt: string;
  seedCreatedAt: string;
  parentScope: PlannedCreationScope;
  policy: PlannedCreationPolicy;
}>;

declare const importCreationContextBrand: unique symbol;
export type ImportCreationContext = Readonly<{ [importCreationContextBrand]: true }>;

export type ImportCreationInput = Readonly<{
  values: ImportCreationValues;
  /** Throws once the step this creation belongs to is no longer held. */
  assertLive: () => Promise<void>;
  /** The last check of who may read what is about to be published; `false` publishes nothing. */
  confirmPublication: () => Promise<boolean>;
}>;

/** A context that is not this module's, is another Crowi's, or names values that contradict each other. */
export class ImportCreationContextError extends Error {
  readonly code = 'import-creation-refused';

  constructor() {
    super('import creation refused');
    this.name = 'ImportCreationContextError';
  }
}

const contexts = new WeakMap<object, { crowi: Crowi; input: ImportCreationInput }>();

const DIGEST = /^[0-9a-f]{64}$/;
const isDigest = (value: unknown): boolean => typeof value === 'string' && DIGEST.test(value);
const isUtcDate = (value: unknown): boolean => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return false;
  return !Number.isNaN(Date.parse(value)) && new Date(value).toISOString() === value;
};

const isScope = (scope: PlannedCreationScope): boolean =>
  (scope.anchorPageId === null || isLowercaseObjectIdHex(scope.anchorPageId)) &&
  isLowercaseObjectIdHex(scope.policyId) &&
  isLowercaseObjectIdHex(scope.headRevision) &&
  Number.isSafeInteger(scope.authorizationEpoch) &&
  scope.authorizationEpoch > 0 &&
  isDigest(scope.manifestDigest);

const isPolicy = (policy: PlannedCreationPolicy, parentScope: PlannedCreationScope): boolean => {
  if (policy.kind === 'inherit') return isDeepStrictEqual(policy.scope, parentScope);
  if (policy.kind !== 'own') return false;
  const { allocation } = policy;
  return (
    typeof allocation.pageRef === 'string' &&
    allocation.pageRef.length > 0 &&
    isLowercaseObjectIdHex(allocation.policyId) &&
    isLowercaseObjectIdHex(allocation.headRevision) &&
    isLowercaseObjectIdHex(allocation.manifestId) &&
    isLowercaseObjectIdHex(allocation.operationId) &&
    typeof policy.managerlessConfirmed === 'boolean' &&
    canonicalizeBindings(policy.bindings).digest === policy.digest
  );
};

function assertValues(values: ImportCreationValues): void {
  const ids = [values.runId, values.pageId, values.creationId, values.seedRevisionId, values.seedStageId, values.creatorId, values.authorId];
  if (
    !ids.every(isLowercaseObjectIdHex) ||
    !Number.isSafeInteger(values.stepIndex) ||
    values.stepIndex < 0 ||
    !isDigest(values.planDigest) ||
    typeof values.creationKey !== 'string' ||
    values.creationKey.length === 0 ||
    typeof values.requestedPath !== 'string' ||
    !values.requestedPath.startsWith('/') ||
    !isUtcDate(values.createdAt) ||
    !isUtcDate(values.seedCreatedAt) ||
    !isScope(values.parentScope) ||
    !isPolicy(values.policy, values.parentScope)
  ) {
    throw new ImportCreationContextError();
  }
}

const deepFreeze = <T>(value: T): T => {
  if (typeof value === 'object' && value !== null) {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
};

export function issueImportCreationContext(crowi: Crowi, input: ImportCreationInput): ImportCreationContext {
  const values = deepFreeze(structuredClone(input.values));
  assertValues(values);
  const context = Object.freeze({}) as ImportCreationContext;
  contexts.set(context, {
    crowi,
    input: Object.freeze({ values, assertLive: input.assertLive, confirmPublication: input.confirmPublication }),
  });
  return context;
}

/** The input a context was issued with, as a detached read-only copy. Only this Crowi's own authentic context answers. */
export function readImportCreationContext(crowi: Crowi, context: ImportCreationContext): ImportCreationInput {
  const issued = contexts.get(context);
  if (!issued || issued.crowi !== crowi) throw new ImportCreationContextError();
  return issued.input;
}

/** What the receipt of a creation records of the step that owns it. */
export const importOwnerOf = (values: ImportCreationValues): CreationImportOwner => ({
  runId: values.runId,
  stepIndex: values.stepIndex,
  planDigest: values.planDigest,
  creationKey: values.creationKey,
  valuesDigest: sha256Hex(canonicalJson(values)),
});

export const importActorKey = (values: ImportCreationValues): string => `system-import:${values.runId}`;

const idText = (id: Types.ObjectId | null): string | null => (id ? objectIdHex(id) : null);

export function sameReceiptScope(scope: CreationReceiptScope, planned: PlannedCreationScope): boolean {
  return (
    scope.authority === 'model' &&
    idText(scope.anchorPageId) === planned.anchorPageId &&
    idText(scope.policyId) === planned.policyId &&
    scope.headRevision === planned.headRevision &&
    scope.authorizationEpoch === planned.authorizationEpoch &&
    scope.manifestDigest === planned.manifestDigest
  );
}

/** Whether a stored receipt is the one these very values prepared: a context of the same step with another policy is not. */
export function receiptMatchesImport(values: ImportCreationValues, pageId: Types.ObjectId, receipt: CreationReceipt): boolean {
  return (
    receipt.command === 'import.page.create' &&
    isDeepStrictEqual(receipt.importOwner, importOwnerOf(values)) &&
    receipt.actorKey === importActorKey(values) &&
    idText(pageId) === values.pageId &&
    idText(receipt.creationId) === values.creationId &&
    idText(receipt.seedRevisionId) === values.seedRevisionId &&
    idText(receipt.seedStageId) === values.seedStageId &&
    receipt.requestedPath === values.requestedPath &&
    sameReceiptScope(receipt.scope, values.parentScope)
  );
}
