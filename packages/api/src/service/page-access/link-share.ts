/**
 * Link sharing of one Page: the access key a claim must present, who may read or replace it, the list of claimants,
 * and the retirement of a Page's claims when the link stops being what they claimed it under.
 *
 * The key is derived from the Page's share record and the server's signing secret; neither the key nor the record's
 * nonce leaves this module except as the key a manager asks for.
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { UserPublicStatus } from '@crowi/api-contract';
import { Types } from 'mongoose';
import type Crowi from 'src/crowi';
import { appendAuthorizationAuditEvent } from 'src/models/authorization-audit-event';
import { guarded } from 'src/models/authorization-model-support';
import { type CanonicalPageAccessBinding, FOLLOWS_DEFAULT_KEY, objectIdHex } from 'src/models/page-access-canonical';
import { readCurrentPolicy, readPolicyHeadsByPrincipals } from 'src/models/page-access-policy';
import {
  deletePageLinkShare,
  deletePageLinkShares,
  ensurePageLinkShare,
  listPageLinkSharePageIds,
  readPageLinkShare,
  rotatePageLinkShare,
} from 'src/models/page-link-share';
import {
  countUsersWithPageClaimPrimary,
  findPageClaimHoldersPrimary,
  findUserIdsWithPageClaimPrimary,
  listClaimedPageIdsPrimary,
  readPageLinkClaimSlotPrimary,
  readUserAuthorizationStatesByIds,
} from 'src/models/user-authorization-state';
import { createLogger } from 'src/util/logger';
import { resolveSignedTokenSecret } from 'src/util/signed-token-factory';
import { loadRawPageVersionEvidence } from '../page-authorization-evaluator';
import { linkShareOf } from './access-change-impact';
import { createAdminAuditAppender } from './admin-operations';
import { readVerifiedBindings, segmentRegex } from './anchor-resolver';
import type { LeaseRenewer } from './authorization-operation-types';
import { type AuthorizationOperationPorts, createDefaultAuthorizationPorts } from './authorization-operations';
import { runClaimChangeOperation } from './mutation-operations';

const logger = () => createLogger('crowi:authorization:link-share');

const ACCESS_KEY_LENGTH = 22;
/** Compared against when a Page has no share record, so a missing record costs the same as a wrong key. */
const ABSENT_NONCE = '0'.repeat(32);
const CLAIMANT_LIST_MAX = 100;
const RETIREMENT_BUDGET = 200;
const SELECT_BATCH = 512;

const shareKeyMaterial = (): Buffer => createHmac('sha256', resolveSignedTokenSecret()).update('crowi-page-link-share-v1').digest();

export const accessKeyOf = (pageHex: string, nonce: string): string =>
  createHmac('sha256', shareKeyMaterial()).update(`page-link-share:v1:${pageHex}:${nonce}`).digest('base64url').slice(0, ACCESS_KEY_LENGTH);

export async function verifyPageLinkShareKey(crowi: Crowi, pageId: Types.ObjectId, accessKey: string): Promise<boolean> {
  const share = await readPageLinkShare(crowi, pageId);
  const expected = Buffer.from(accessKeyOf(objectIdHex(pageId), share?.nonce ?? ABSENT_NONCE));
  const given = Buffer.from(typeof accessKey === 'string' ? accessKey : '');
  const sameLength = given.length === expected.length;
  const matches = timingSafeEqual(sameLength ? given : expected, expected);
  return sameLength && matches && share !== null;
}

/** The ports a claim or its removal runs with: the default ones, with the admin audit appender in place. */
export const linkClaimPorts = (): AuthorizationOperationPorts => ({ ...createDefaultAuthorizationPorts(), auditAppender: createAdminAuditAppender() });

// ---------------------------------------------------------------------------------------------
// Management
// ---------------------------------------------------------------------------------------------

/**
 * What the caller's read of the Page decided. Under legacy authority every reader holds full rights, so `canManage` is
 * whether the Page is shared by link at all.
 */
export type LinkShareAccess =
  | { authority: 'model'; canManage: boolean; bindings: readonly CanonicalPageAccessBinding[] }
  | { authority: 'legacy'; canManage: boolean };

type KeyRefusal = { kind: 'forbidden' } | { kind: 'link-share-disabled' };

const keyRefusalOf = (access: LinkShareAccess): KeyRefusal | null => {
  if (!access.canManage) return { kind: 'forbidden' };
  if (access.authority === 'model' && linkShareOf(access.bindings) === null) return { kind: 'link-share-disabled' };
  return null;
};

export type LinkShareKeyOutcome = { kind: 'ok'; accessKey: string } | KeyRefusal;

export async function readPageLinkShareKey(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; actorId: Types.ObjectId; access: LinkShareAccess },
): Promise<LinkShareKeyOutcome> {
  const refusal = keyRefusalOf(input.access);
  if (refusal) return refusal;
  const share = await ensurePageLinkShare(crowi, { pageId: input.pageId, actorId: input.actorId });
  return { kind: 'ok', accessKey: accessKeyOf(objectIdHex(input.pageId), share.nonce) };
}

/** A new key; the keys issued before stop matching. Claims already made are untouched. */
export async function regeneratePageLinkShare(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; actorId: Types.ObjectId; access: LinkShareAccess },
): Promise<LinkShareKeyOutcome> {
  const refusal = keyRefusalOf(input.access);
  if (refusal) return refusal;
  const share = await rotatePageLinkShare(crowi, { pageId: input.pageId, actorId: input.actorId });
  await appendAuthorizationAuditEvent(crowi, {
    operationId: objectIdHex(new Types.ObjectId()),
    at: new Date(),
    actorId: input.actorId,
    kind: 'link-share.regenerate',
    target: { pageId: input.pageId },
    outcome: 'succeeded',
  });
  return { kind: 'ok', accessKey: accessKeyOf(objectIdHex(input.pageId), share.nonce) };
}

type ClaimantRefusal = { kind: 'forbidden' } | { kind: 'policy-model-required' };

const claimantRefusalOf = (access: LinkShareAccess): ClaimantRefusal | null => {
  if (access.authority === 'legacy') return { kind: 'policy-model-required' };
  return access.canManage ? null : { kind: 'forbidden' };
};

export type PageLinkClaimantsOutcome =
  | { kind: 'ok'; claimantCount: number; claimants: { userId: string; username: string; name: string; deleted?: true }[]; claimantsTruncated: boolean }
  | ClaimantRefusal;

export async function readPageLinkClaimants(crowi: Crowi, input: { pageId: Types.ObjectId; access: LinkShareAccess }): Promise<PageLinkClaimantsOutcome> {
  const refusal = claimantRefusalOf(input.access);
  if (refusal) return refusal;
  const claimantCount = await countUsersWithPageClaimPrimary(crowi, input.pageId);
  const listed = await findUserIdsWithPageClaimPrimary(crowi, input.pageId, { limit: CLAIMANT_LIST_MAX });
  // The listing also finds actors who only hold a reservation; they are not claimants yet.
  const states = listed.items.length > 0 ? await readUserAuthorizationStatesByIds(crowi, listed.items) : [];
  const claimed = new Set(states.filter((state) => state.claims.some((claim) => claim.pageId.equals(input.pageId))).map((state) => objectIdHex(state.userId)));
  const ids = listed.items.filter((userId) => claimed.has(objectIdHex(userId)));
  const rows = await guarded('user', () =>
    crowi
      .model('User')
      .find({ _id: { $in: ids } })
      .select('username name status')
      .lean<{ _id: Types.ObjectId; username?: string; name?: string; status?: number }[]>()
      .exec(),
  );
  const names = new Map(rows.map((row) => [objectIdHex(row._id), row]));
  return {
    kind: 'ok',
    claimantCount,
    claimants: ids.map((userId) => {
      const userHex = objectIdHex(userId);
      const user = names.get(userHex);
      if (user?.status === UserPublicStatus.DELETED) return { userId: userHex, username: '', name: '', deleted: true as const };
      return { userId: userHex, username: user?.username ?? '', name: user?.name ?? '' };
    }),
    claimantsTruncated: claimantCount > CLAIMANT_LIST_MAX,
  };
}

/** Whether the actor holds neither a claim nor a reservation on the Page, as the primary has it. */
async function isClaimGone(crowi: Crowi, userId: Types.ObjectId, pageId: Types.ObjectId): Promise<boolean> {
  const slot = await readPageLinkClaimSlotPrimary(crowi, { userId, pageId });
  return !slot.claimed && slot.reservation === null;
}

/**
 * Remove one actor's claim and judge it from the primary: the operation's own answer says nothing for a Page the actor
 * cannot read, and a removal whose obligations are still pending has already taken the claim.
 */
async function removeClaim(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; userId: Types.ObjectId; auditActorId: Types.ObjectId; auditDetail: 'revoked' | 'link-share-disabled' | 'policy-changed' },
): Promise<boolean> {
  await runClaimChangeOperation(
    crowi,
    { pageId: input.pageId, actorId: input.userId, action: 'remove', auditActorId: input.auditActorId, auditDetail: input.auditDetail },
    { ports: linkClaimPorts(), followUpWaitMs: 0 },
  );
  return isClaimGone(crowi, input.userId, input.pageId);
}

export type RevokePageLinkClaimOutcome = { kind: 'ok'; revoked: boolean } | { kind: 'in-progress' } | ClaimantRefusal;

export async function revokePageLinkClaim(
  crowi: Crowi,
  input: { pageId: Types.ObjectId; userId: Types.ObjectId; actorId: Types.ObjectId; access: LinkShareAccess },
): Promise<RevokePageLinkClaimOutcome> {
  const refusal = claimantRefusalOf(input.access);
  if (refusal) return refusal;
  if (await isClaimGone(crowi, input.userId, input.pageId)) return { kind: 'ok', revoked: false };
  const removed = await removeClaim(crowi, { pageId: input.pageId, userId: input.userId, auditActorId: input.actorId, auditDetail: 'revoked' });
  return removed ? { kind: 'ok', revoked: true } : { kind: 'in-progress' };
}

// ---------------------------------------------------------------------------------------------
// Retirement
// ---------------------------------------------------------------------------------------------

/** `remaining`: the Pages something was left on; an `incomplete` without it leaves every given Page. */
export type LinkClaimRetirement = { kind: 'complete' } | { kind: 'incomplete'; remaining?: Types.ObjectId[] };

/** `disabled`: retire only where the Page's effective policy has no link share. `policy-changed`: retire regardless. */
export type LinkClaimRetirementRule = 'disabled' | 'policy-changed';

/** Every Page that has a claim (from the actors' authoritative state) or a share record. */
async function listCandidatePageIds(crowi: Crowi): Promise<Types.ObjectId[]> {
  const found = new Map<string, Types.ObjectId>();
  for (const list of [listClaimedPageIdsPrimary, listPageLinkSharePageIds]) {
    let after: Types.ObjectId | null = null;
    do {
      const batch: Awaited<ReturnType<typeof list>> = await list(crowi, { after });
      for (const pageId of batch.items) found.set(objectIdHex(pageId), pageId);
      after = batch.next;
    } while (after);
  }
  return [...found.values()];
}

/**
 * The candidate Pages that follow `policyId` (trashed Pages and redirect stubs included, since they hold a pointer
 * too), limited to the region under `regionPath` when given.
 */
async function selectLinkClaimPagesFollowing(crowi: Crowi, input: { policyId: Types.ObjectId; regionPath?: string | null }): Promise<Types.ObjectId[]> {
  const candidates = await listCandidatePageIds(crowi);
  const policyIds = [input.policyId, ...(await policiesComposedFrom(crowi, input.policyId))];
  const selected: Types.ObjectId[] = [];
  for (let start = 0; start < candidates.length; start += SELECT_BATCH) {
    const filter: Record<string, unknown> = {
      _id: { $in: candidates.slice(start, start + SELECT_BATCH) },
      effectiveAccessPolicyId: { $in: policyIds },
      ...(input.regionPath ? { path: { $regex: segmentRegex(input.regionPath) } } : {}),
    };
    const rows = (await guarded('page', () =>
      crowi
        .model('Page')
        .collection.find(filter, { projection: { _id: 1 }, readPreference: 'primary' })
        .toArray(),
    )) as unknown as { _id: Types.ObjectId }[];
    selected.push(...rows.map((row) => row._id));
  }
  return selected;
}

/** The "follows the default" policies, when `policyId` is the root: what changes on the root changes on their Pages too. */
async function policiesComposedFrom(crowi: Crowi, policyId: Types.ObjectId): Promise<Types.ObjectId[]> {
  const head = await readCurrentPolicy(crowi, policyId);
  if (head?.scopeKey !== 'root') return [];
  const found: Types.ObjectId[] = [];
  let after: Types.ObjectId | undefined;
  do {
    const page = await readPolicyHeadsByPrincipals(crowi, { principalKeys: [FOLLOWS_DEFAULT_KEY], after });
    found.push(...page.items.map((item) => item._id));
    after = page.next ?? undefined;
  } while (after);
  return found;
}

/** Whether the Page still shares by link; `null` when its effective policy cannot be read. */
export async function sharesByLink(crowi: Crowi, pageId: Types.ObjectId): Promise<boolean | null> {
  const page = await loadRawPageVersionEvidence(crowi, pageId);
  if (!page) return false;
  if (!page.effectiveAccessPolicyId) return null;
  const head = await readCurrentPolicy(crowi, page.effectiveAccessPolicyId);
  const bindings = head ? await readVerifiedBindings(crowi, head) : null;
  return bindings ? linkShareOf(bindings) !== null : null;
}

/**
 * `policy-changed` over many Pages: one delete of the share records and one listing of the claim holders, then each
 * claim removed as before. The budget stays per Page, so a change one Page at a time could finish is not left pending.
 */
async function retirePolicyChangedClaimsOfPages(
  crowi: Crowi,
  input: { pageIds: readonly Types.ObjectId[]; actorId: Types.ObjectId; budget?: number; renew?: LeaseRenewer },
): Promise<LinkClaimRetirement> {
  const perPage = input.budget ?? RETIREMENT_BUDGET;
  const spent = new Map<string, number>();
  const remaining = new Map<string, Types.ObjectId>();
  const report = (err: unknown, pageId?: Types.ObjectId) =>
    logger().warn('link claim retirement failed', {
      errorName: err instanceof Error ? err.name : 'unknown',
      ...(pageId ? { pageId: objectIdHex(pageId) } : {}),
    });
  try {
    if (input.renew && (await input.renew()) === 'lease-lost') return { kind: 'incomplete' };
    await deletePageLinkShares(crowi, input.pageIds);
    let after: Types.ObjectId | null = null;
    do {
      const holders: Awaited<ReturnType<typeof findPageClaimHoldersPrimary>> = await findPageClaimHoldersPrimary(crowi, input.pageIds, { after });
      for (const { userId, pageIds } of holders.items) {
        for (const pageId of pageIds) {
          const key = objectIdHex(pageId);
          const used = spent.get(key) ?? 0;
          if (used >= perPage) {
            remaining.set(key, pageId);
            continue;
          }
          spent.set(key, used + 1);
          if (input.renew && (await input.renew()) === 'lease-lost') return { kind: 'incomplete' };
          try {
            if (!(await removeClaim(crowi, { pageId, userId, auditActorId: input.actorId, auditDetail: 'policy-changed' }))) remaining.set(key, pageId);
          } catch (err) {
            report(err, pageId);
            remaining.set(key, pageId);
          }
        }
      }
      after = holders.nextAfter;
    } while (after);
  } catch (err) {
    report(err);
    return { kind: 'incomplete' };
  }
  return remaining.size === 0 ? { kind: 'complete' } : { kind: 'incomplete', remaining: [...remaining.values()] };
}

/**
 * Retire the claims of the given Pages: the share record first (so an old key stops working even if this stops
 * part-way), then every claimant, up to `budget` actors in one call. Under `policy-changed` over several Pages,
 * `budget` is per Page instead, and the Pages left unfinished come back in `remaining`. It never throws; anything it
 * could not finish answers `incomplete`.
 */
export async function retireLinkClaims(
  crowi: Crowi,
  input: { pageIds: readonly Types.ObjectId[]; rule: LinkClaimRetirementRule; actorId: Types.ObjectId; budget?: number; renew?: LeaseRenewer },
): Promise<LinkClaimRetirement> {
  if (input.pageIds.length === 0) return { kind: 'complete' };
  if (input.rule === 'policy-changed' && input.pageIds.length > 1) return retirePolicyChangedClaimsOfPages(crowi, input);
  let budget = input.budget ?? RETIREMENT_BUDGET;
  let complete = true;
  const auditDetail = input.rule === 'disabled' ? 'link-share-disabled' : 'policy-changed';
  const report = (err: unknown, pageId: Types.ObjectId) => {
    complete = false;
    logger().warn('link claim retirement failed', {
      errorName: err instanceof Error ? err.name : 'unknown',
      pageId: objectIdHex(pageId),
    });
  };

  // A Page with neither a share record nor a claim costs one no-op delete and one empty listing, so the given Pages are
  // visited as they are: a move calls this once per Page, and listing every candidate of the wiki each time would not do.
  for (const pageId of input.pageIds) {
    try {
      if (input.rule === 'disabled') {
        const shared = await sharesByLink(crowi, pageId);
        if (shared === null) complete = false;
        if (shared !== false) continue;
      }
      await deletePageLinkShare(crowi, pageId);
      let after: Types.ObjectId | null = null;
      do {
        const claimants: Awaited<ReturnType<typeof findUserIdsWithPageClaimPrimary>> = await findUserIdsWithPageClaimPrimary(crowi, pageId, { after });
        for (const userId of claimants.items) {
          if (budget <= 0) return { kind: 'incomplete' };
          budget -= 1;
          if (input.renew && (await input.renew()) === 'lease-lost') return { kind: 'incomplete' };
          try {
            if (!(await removeClaim(crowi, { pageId, userId, auditActorId: input.actorId, auditDetail }))) complete = false;
          } catch (err) {
            report(err, pageId);
          }
        }
        after = claimants.nextAfter;
      } while (after);
    } catch (err) {
      report(err, pageId);
    }
  }
  return complete ? { kind: 'complete' } : { kind: 'incomplete' };
}

/**
 * Before the wiki-wide default is replaced by bindings that share by link: retire what an earlier disable left over.
 * A replacement that disables sharing does nothing here, so it is never blocked by what it is about to retire.
 */
export async function retireRootLinkClaimsBefore(
  crowi: Crowi,
  input: { policyId: Types.ObjectId; bindings: readonly CanonicalPageAccessBinding[]; actorId: Types.ObjectId },
): Promise<LinkClaimRetirement> {
  if (linkShareOf(input.bindings) === null) return { kind: 'complete' };
  return retireDisabledLinkClaimsUnder(crowi, { policyId: input.policyId, actorId: input.actorId });
}

/** `retireLinkClaims` under the `disabled` rule for the Pages that follow one policy. */
export async function retireDisabledLinkClaimsUnder(
  crowi: Crowi,
  input: { policyId: Types.ObjectId; regionPath?: string | null; actorId: Types.ObjectId; renew?: LeaseRenewer },
): Promise<LinkClaimRetirement> {
  let pageIds: Types.ObjectId[];
  try {
    pageIds = await selectLinkClaimPagesFollowing(crowi, input);
  } catch (err) {
    logger().warn('link claim retirement could not select its pages', { errorName: err instanceof Error ? err.name : 'unknown' });
    return { kind: 'incomplete' };
  }
  return retireLinkClaims(crowi, { pageIds, rule: 'disabled', actorId: input.actorId, renew: input.renew });
}
