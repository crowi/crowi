import type { PageAccessHistorySide, PageHistoryPayloadByKind } from '@crowi/api-contract';
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { SnapshotIntegrityError } from 'src/models/authorization-model-support';
import { canonicalizeBindings, type LowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { readSnapshotGrants } from 'src/models/page-access-grant';
import { readCurrentPolicy } from 'src/models/page-access-policy';
import { readSnapshotManifest } from 'src/models/page-access-snapshot-manifest';

/** One side of an `access_policy_changed` entry: an exact policy snapshot, and whether it is the anchor's own policy. */
export interface PolicyHistorySideRef {
  policyId: Types.ObjectId | null;
  policyRevision: LowercaseObjectIdHex | null;
  own: boolean;
}

type PolicyChange = Pick<PageHistoryPayloadByKind['access_policy_changed'], 'before' | 'after'>;

/**
 * The bindings of one exact snapshot, read by revision rather than from the live head: snapshots are immutable and
 * never deleted, so a resumed operation writes the same entry it would have written the first time. `null` when the
 * snapshot cannot be shown faithfully (no revision, or a manifest that is missing, incomplete or disagrees with its rows).
 */
async function readSide(crowi: Crowi, ref: PolicyHistorySideRef): Promise<PageAccessHistorySide | null> {
  if (!ref.policyId || !ref.policyRevision) return null;
  const manifest = await readSnapshotManifest(crowi, { policyId: ref.policyId, policyRevision: ref.policyRevision });
  if (!manifest || manifest.state !== 'complete') return null;
  const bindings = await readSnapshotGrants(crowi, { policyId: ref.policyId, policyRevision: ref.policyRevision });
  if (bindings.length !== manifest.bindingCount || canonicalizeBindings(bindings).digest !== manifest.bindingDigest) return null;
  const wire = canonicalizeBindings(bindings).sorted.map((b) => ({ principalType: b.principalType, principalId: b.principalId, level: b.level }));
  if (ref.own) return { source: 'own', bindings: wire };
  const head = await readCurrentPolicy(crowi, ref.policyId);
  if (!head) return null;
  return head.anchorPageId ? { source: 'ancestor', ancestorPageId: objectIdHex(head.anchorPageId), bindings: wire } : { source: 'root', bindings: wire };
}

/**
 * The `before` / `after` an `access_policy_changed` entry records, or nothing when either side cannot be read: a
 * one-sided entry would read as a change from (or to) nothing. A recovery repair's predecessor is the usual case of an
 * unreadable side; the entry then says only what happened, as entries written before the diff was recorded do.
 */
export async function readPolicyChangeSides(crowi: Crowi, refs: { before: PolicyHistorySideRef; after: PolicyHistorySideRef }): Promise<PolicyChange> {
  try {
    const before = await readSide(crowi, refs.before);
    const after = await readSide(crowi, refs.after);
    return before && after ? { before, after } : {};
  } catch (err) {
    if (err instanceof SnapshotIntegrityError) return {};
    throw err;
  }
}
