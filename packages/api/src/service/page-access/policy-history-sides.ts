import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { SnapshotIntegrityError } from 'src/models/authorization-model-support';
import { type LowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { readVerifiedSnapshotGrants } from 'src/models/page-access-grant';
import { readCurrentPolicy } from 'src/models/page-access-policy';
import type { PageAccessHistorySide, StoredPageHistoryPayloadByKind } from 'src/models/page-history-event';

/** One side of an `access_policy_changed` entry: an exact policy snapshot, and whether it is the anchor's own policy. */
export interface PolicyHistorySideRef {
  policyId: Types.ObjectId | null;
  policyRevision: LowercaseObjectIdHex | null;
  own: boolean;
}

type AccessPolicyChangedPayload = StoredPageHistoryPayloadByKind['access_policy_changed'];

/**
 * The bindings of one exact snapshot, read by revision rather than from the live head: snapshots are immutable and
 * never deleted, so a resumed operation writes the same entry it would have written the first time. `null` when the
 * side names no snapshot; a snapshot that does not verify throws `SnapshotIntegrityError`.
 */
async function readSide(crowi: Crowi, ref: PolicyHistorySideRef): Promise<PageAccessHistorySide | null> {
  if (!ref.policyId || !ref.policyRevision) return null;
  const bindings = [...(await readVerifiedSnapshotGrants(crowi, { policyId: ref.policyId, policyRevision: ref.policyRevision }))];
  if (ref.own) return { source: 'own', bindings };
  const head = await readCurrentPolicy(crowi, ref.policyId);
  if (!head) return null;
  return head.anchorPageId ? { source: 'ancestor', ancestorPageId: objectIdHex(head.anchorPageId), bindings } : { source: 'root', bindings };
}

/**
 * The `before` / `after` an `access_policy_changed` entry records, or nothing when either side cannot be read: a
 * one-sided entry would read as a change from (or to) nothing. A recovery repair's predecessor is the usual case of an
 * unreadable side; the entry then says only what happened, as entries written before the diff was recorded do.
 */
async function readPolicyChangeSides(
  crowi: Crowi,
  refs: { before: PolicyHistorySideRef; after: PolicyHistorySideRef },
): Promise<Pick<AccessPolicyChangedPayload, 'before' | 'after'>> {
  try {
    const [before, after] = await Promise.all([readSide(crowi, refs.before), readSide(crowi, refs.after)]);
    return before && after ? { before, after } : {};
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return {};
    throw err;
  }
}

/** The `access_policy_changed` event every writer records: what happened, and the bindings before and after when both read. */
export async function accessPolicyChangedEvent(
  crowi: Crowi,
  input: { action: AccessPolicyChangedPayload['action']; operationId: string; before: PolicyHistorySideRef; after: PolicyHistorySideRef },
): Promise<{ kind: 'access_policy_changed'; payload: AccessPolicyChangedPayload }> {
  const sides = await readPolicyChangeSides(crowi, { before: input.before, after: input.after });
  return { kind: 'access_policy_changed', payload: { action: input.action, operationId: input.operationId, ...sides } };
}
