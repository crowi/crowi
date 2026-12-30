import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { parseCreationReceipt } from 'src/models/access-components';
import { SnapshotIntegrityError } from 'src/models/authorization-model-support';
import { readRawPageRowForAuthorization } from 'src/models/page';
import { canonicalizeBindings, type LowercaseObjectIdHex, objectIdHex, type ValidatedPageAccessBindings } from 'src/models/page-access-canonical';
import { readCurrentPolicyGrants } from 'src/models/page-access-grant';
import { insertHeadedPolicy, type PolicySnapshotHead, readPolicyByScope } from 'src/models/page-access-policy';
import type { HierarchyCreationContext } from './hierarchy-creation';
import { ImportCreationContextError, readImportCreationContext, receiptMatchesImport } from './import-creation';
import { createSnapshot, type PolicyPublisher, type SnapshotConfirmation } from './policy-bindings';

/**
 * The own policy a Page is born with: published under the Page's id before the Page's publication points at it. A
 * producer prepares one complete head; replaying the same input converges on the same snapshot, and another head
 * already standing for the Page is neither adopted nor replaced.
 */

export type GenesisPolicyInput = Readonly<{
  pageId: Types.ObjectId;
  policyId: Types.ObjectId;
  headRevision: LowercaseObjectIdHex;
  ownerOperationId: Types.ObjectId;
  manifestId?: Types.ObjectId;
  /** The accepted result of the ordinary binding validation. */
  bindings: ValidatedPageAccessBindings;
  publisher: PolicyPublisher;
  confirmation: SnapshotConfirmation;
}>;

export type GenesisPolicyIdentity = Readonly<{ policyId: Types.ObjectId; headRevision: string; digest: string }>;

export type GenesisPolicyReadResult = { kind: 'ready'; head: PolicySnapshotHead } | { kind: 'missing' } | { kind: 'mismatch' };

export type GenesisPolicyResult =
  | GenesisPolicyReadResult
  | { kind: 'conflict' }
  | Extract<Awaited<ReturnType<typeof createSnapshot>>, { kind: 'destructive-confirmation-required' }>;

/** The head standing for the Page's own policy, verified down to its grant rows, when it is exactly the expected one. */
export async function readCreationGenesisPolicy(crowi: Crowi, pageId: Types.ObjectId, expected: GenesisPolicyIdentity): Promise<GenesisPolicyReadResult> {
  try {
    const head = await readPolicyByScope(crowi, { kind: 'page', anchorPageId: pageId });
    if (!head) return { kind: 'missing' };
    if (!head._id.equals(expected.policyId) || head.headRevision !== expected.headRevision || head.authorizationEpoch !== 1) return { kind: 'mismatch' };
    const grants = await readCurrentPolicyGrants(crowi, head);
    return canonicalizeBindings(grants).digest === expected.digest ? { kind: 'ready', head } : { kind: 'mismatch' };
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return { kind: 'mismatch' };
    throw err;
  }
}

/** The input must be exactly the plan's allocation and bindings, and the Page its own unpublished receipt's. */
async function assertPlannedInput(crowi: Crowi, context: HierarchyCreationContext, input: GenesisPolicyInput): Promise<void> {
  if (context.kind !== 'import') throw new ImportCreationContextError();
  const { values, assertLive } = readImportCreationContext(crowi, context.importContext);
  await assertLive();
  const { policy } = values;
  if (
    policy.kind !== 'own' ||
    input.publisher !== 'system' ||
    objectIdHex(input.pageId) !== values.pageId ||
    objectIdHex(input.policyId) !== policy.allocation.policyId ||
    input.headRevision !== policy.allocation.headRevision ||
    objectIdHex(input.ownerOperationId) !== policy.allocation.operationId ||
    !input.manifestId ||
    objectIdHex(input.manifestId) !== policy.allocation.manifestId ||
    canonicalizeBindings(input.bindings).digest !== policy.digest ||
    input.confirmation.destructive !== policy.managerlessConfirmed ||
    (input.confirmation.destructive && (input.confirmation.digest !== policy.digest || input.confirmation.reason !== 'no-actionable-manager'))
  ) {
    throw new ImportCreationContextError();
  }
  const row = (await readRawPageRowForAuthorization(crowi, input.pageId)) as Record<string, unknown> | null;
  const receipt = row ? parseCreationReceipt(row) : null;
  if (!receipt || receipt === 'malformed' || receipt.state !== 'prepared' || !receiptMatchesImport(values, input.pageId, receipt)) {
    throw new ImportCreationContextError();
  }
}

export async function ensureCreationGenesisPolicy(crowi: Crowi, context: HierarchyCreationContext, input: GenesisPolicyInput): Promise<GenesisPolicyResult> {
  await assertPlannedInput(crowi, context, input);
  const scope = { kind: 'page', anchorPageId: input.pageId } as const;
  const identity = { policyId: input.policyId, headRevision: input.headRevision, digest: canonicalizeBindings(input.bindings).digest };

  const standing = await readCreationGenesisPolicy(crowi, input.pageId, identity);
  if (standing.kind === 'mismatch') return { kind: 'conflict' };

  const snapshot = await createSnapshot(crowi, {
    policyId: input.policyId,
    policyRevision: input.headRevision,
    ownerOperationId: input.ownerOperationId,
    expectedHeadRevision: null,
    bindings: input.bindings,
    scope: { ...scope, publisher: input.publisher },
    confirmation: input.confirmation,
    manifestId: input.manifestId,
  });
  if (snapshot.kind === 'destructive-confirmation-required') return snapshot;
  if (snapshot.kind !== 'complete') return { kind: 'conflict' };

  if (standing.kind === 'missing') {
    const inserted = await insertHeadedPolicy(crowi, { policyId: input.policyId, scope, snapshotRef: snapshot.ref });
    if (inserted.kind !== 'inserted' && inserted.kind !== 'duplicate-scope') return { kind: 'conflict' };
  }
  const read = await readCreationGenesisPolicy(crowi, input.pageId, identity);
  return read.kind === 'ready' ? read : { kind: 'conflict' };
}
