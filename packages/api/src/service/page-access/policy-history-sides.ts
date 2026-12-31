import type { PageAccessFollowCause } from '@crowi/api-contract';
import type { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { nullOrValue, type PageAccessTransition } from 'src/models/access-components';
import { SnapshotIntegrityError } from 'src/models/authorization-model-support';
import { FOLLOWS_DEFAULT_KEY, type LowercaseObjectIdHex, objectIdHex } from 'src/models/page-access-canonical';
import { readVerifiedSnapshotGrants } from 'src/models/page-access-grant';
import { readCurrentPolicy, readPolicyByScope } from 'src/models/page-access-policy';
import { readSnapshotManifest } from 'src/models/page-access-snapshot-manifest';
import type { PageAccessHistorySide, StoredPageHistoryPayloadByKind } from 'src/models/page-history-event';
import { composeStored } from './default-overlay';
import type { PageTransitionFinal } from './page-transition';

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
  // A marked revision stores only its owner: what it decided is the default composed with them when this entry is written.
  const manifest = await readSnapshotManifest(crowi, { policyId: ref.policyId, policyRevision: ref.policyRevision });
  if (manifest?.principalSummary.includes(FOLLOWS_DEFAULT_KEY)) {
    const composed = await composeStored(crowi, { headPrincipals: manifest.principalSummary }, bindings);
    return { source: 'root', bindings: [...composed] };
  }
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
  input: { action: 'install' | 'replace' | 'remove'; operationId: string; before: PolicyHistorySideRef; after: PolicyHistorySideRef },
): Promise<{ kind: 'access_policy_changed'; payload: AccessPolicyChangedPayload }> {
  const sides = await readPolicyChangeSides(crowi, { before: input.before, after: input.after });
  return { kind: 'access_policy_changed', payload: { action: input.action, operationId: input.operationId, ...sides } };
}

/**
 * Reads each snapshot side at most once for one release pass over a region: every Page that follows the same policy
 * shares the same side, so a pass reads one snapshot per policy revision, never one per Page. A snapshot that does not
 * verify reads as no side.
 */
export interface PolicySideReader {
  read(ref: PolicyHistorySideRef): Promise<PageAccessHistorySide | null>;
}

export function createPolicySideReader(crowi: Crowi): PolicySideReader {
  const memo = new Map<string, Promise<PageAccessHistorySide | null>>();
  return {
    read(ref) {
      if (!ref.policyId || !ref.policyRevision) return Promise.resolve(null);
      const key = `${objectIdHex(ref.policyId)}:${ref.policyRevision}:${ref.own ? 'own' : 'inherited'}`;
      let side = memo.get(key);
      if (!side) {
        side = readSide(crowi, ref).catch((err: unknown) => {
          if (err instanceof SnapshotIntegrityError) return null;
          throw err;
        });
        memo.set(key, side);
      }
      return side;
    },
  };
}

/**
 * The head revision each policy an operation touches was at when the operation was accepted, by policy id. A side is
 * read only at a revision an operation fixed: a binding edit to one of those policies is not serialized with the
 * operation, and a resume must record the same sides as the first attempt did. A policy missing here records no sides.
 */
export type PolicyRevisions = ReadonlyMap<string, LowercaseObjectIdHex>;

/** The pointer a released Page moves between, or null when the release leaves it where it was or under no policy. */
export function pointerChangeOf(
  marker: Pick<PageAccessTransition, 'sourceDigestInputs'>,
  final: PageTransitionFinal,
): { before: Types.ObjectId | null; after: Types.ObjectId } | null {
  return policyPointerChange(nullOrValue(marker.sourceDigestInputs.effectiveAccessPolicyId), final.effectiveAccessPolicyId ?? null);
}

/** The change from one followed policy to another, or `null` when there is no final policy or it is the same one. */
export function policyPointerChange(
  before: Types.ObjectId | null,
  after: Types.ObjectId | null,
): { before: Types.ObjectId | null; after: Types.ObjectId } | null {
  if (!after) return null;
  return before?.equals(after) ? null : { before, after };
}

/**
 * What the `follow` entry of a repair that points a Page back at its own policy needs: the Page's own policy, and the
 * predecessor's current head, which no operation fixed (nothing edits a binding while a repair runs). Unchanged for
 * any other target.
 */
export async function ownTargetHistory(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; change: { before: Types.ObjectId | null; after: Types.ObjectId }; revisions: PolicyRevisions },
): Promise<{ revisions: PolicyRevisions; ownPolicyId?: Types.ObjectId }> {
  const unreadableAsNull = (err: unknown): null => {
    if (err instanceof SnapshotIntegrityError) return null;
    throw err;
  };
  const own = await readPolicyByScope(crowi, { kind: 'page', anchorPageId: input.pageId }).catch(unreadableAsNull);
  if (!own?._id.equals(input.change.after)) return { revisions: input.revisions };
  // An unreadable predecessor leaves only its own revision out; the new side is still the Page's own.
  const before = input.change.before ? await readCurrentPolicy(crowi, input.change.before).catch(unreadableAsNull) : null;
  const revisions = new Map(input.revisions);
  if (before?.headRevision) revisions.set(objectIdHex(before._id), before.headRevision);
  return { revisions, ownPolicyId: own._id };
}

/**
 * The `follow` entry of one Page an operation re-pointed: what it followed before and after (both sides or neither),
 * why, and the Page whose operation caused it. Never the anchor's own entry: that is `install` or `remove`.
 */
export async function accessPolicyFollowedEvent(
  sides: PolicySideReader,
  input: {
    operationId: string;
    cause: PageAccessFollowCause;
    causePageId: Types.ObjectId | null;
    revisions: PolicyRevisions;
    change: { before: Types.ObjectId | null; after: Types.ObjectId };
    /** The Page's own policy, when it is involved: its side reads as `own`, not as an ancestor's (the Page itself). */
    ownPolicyId?: Types.ObjectId;
  },
): Promise<{ kind: 'access_policy_changed'; payload: AccessPolicyChangedPayload }> {
  const refOf = (policyId: Types.ObjectId | null): PolicyHistorySideRef => ({
    policyId,
    policyRevision: policyId ? (input.revisions.get(objectIdHex(policyId)) ?? null) : null,
    own: !!policyId && !!input.ownPolicyId?.equals(policyId),
  });
  const [before, after] = await Promise.all([sides.read(refOf(input.change.before)), sides.read(refOf(input.change.after))]);
  const causePageId = input.cause !== 'recovery' && input.causePageId ? { causePageId: objectIdHex(input.causePageId) } : {};
  return {
    kind: 'access_policy_changed',
    payload: {
      action: 'follow',
      operationId: input.operationId,
      cause: input.cause,
      ...causePageId,
      ...(before && after ? { before, after } : {}),
    },
  };
}
