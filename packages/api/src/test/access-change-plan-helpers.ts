import { ALL_SCOPES, type AccessChangeCommand, type AccessChangePlan, type AccessChangeReview } from '@crowi/api-contract';
import { Types } from 'mongoose';
import { type AccessChangePlanDocument, readAccessChangePlan } from 'src/models/access-change-plan';
import { approveAccessChange, reviewAccessChange } from 'src/service/page-access/access-change-approval';
import { AccessChangeRefusal, type AccessChangePrincipal, proposeAccessChange } from 'src/service/page-access/access-change-plans';
import { createAdminAuthorizationDispatcher } from 'src/service/page-access/admin-operations';
import { binding, collectionOf, hexOf, makeUser, newId, pageUnder, publishPolicy } from './authorization-fixtures';
import { crowi } from './setup';

/** Shared setup for the tests of permission-change plans: propose, review and approve through the real services. */

export const plans = () => collectionOf('accesschangeplans');
export const operations = () => collectionOf('authorizationoperations');

let seq = 0;
export const nextPlanKey = () => `approval-key-${Date.now().toString(36)}-${seq++}-xxxxxxxx`;
export const nextPath = () => `/authz-approval-${seq++}`;

export const principal = (userId: Types.ObjectId, over: Partial<AccessChangePrincipal> = {}): AccessChangePrincipal => ({
  userId,
  admin: false,
  scopes: ALL_SCOPES,
  credential: { kind: 'web', scopes: [] },
  ...over,
});

export const adminUser = async () => {
  const user = await makeUser(crowi);
  await collectionOf('users').updateOne({ _id: user._id }, { $set: { admin: true } });
  return user;
};

export const dispatcherOf = (publisher: () => Promise<void> = async () => undefined) =>
  createAdminAuthorizationDispatcher(crowi, { invalidationPublisher: publisher });

export const refusalOf = (value: unknown): AccessChangeRefusal => {
  if (!(value instanceof AccessChangeRefusal)) throw new Error(`expected a refusal, got ${JSON.stringify(value)}`);
  return value;
};
export const okOf = <T>(value: T | AccessChangeRefusal): T => {
  if (value instanceof AccessChangeRefusal) throw new Error(`refused: ${value.code} ${JSON.stringify(value.details)}`);
  return value;
};

export const ownedPage = async (bindings: Array<ReturnType<typeof binding>>, path = nextPath()) => {
  const pageId = newId();
  const head = await publishPolicy(crowi, bindings, { kind: 'page', anchorPageId: pageId });
  await pageUnder(head, { _id: pageId, path });
  return { pageId, head };
};

export const replace = (pageId: Types.ObjectId, bindings: Array<ReturnType<typeof binding>>): AccessChangeCommand => ({
  kind: 'page-policy.replace',
  pageId: hexOf(pageId),
  bindings: bindings as never,
});

/** Propose `command` as `who` and hand back the stored row. */
export async function propose(who: AccessChangePrincipal, command: AccessChangeCommand): Promise<AccessChangePlanDocument> {
  const plan = okOf(await proposeAccessChange(crowi, who, { command }, nextPlanKey())) as AccessChangePlan;
  return (await readAccessChangePlan(crowi, new Types.ObjectId(plan.planId))) as AccessChangePlanDocument;
}

export const reload = async (plan: AccessChangePlanDocument) => (await readAccessChangePlan(crowi, plan._id)) as AccessChangePlanDocument;

export async function review(who: AccessChangePrincipal, plan: AccessChangePlanDocument): Promise<AccessChangeReview> {
  return okOf(await reviewAccessChange(crowi, who, await reload(plan)));
}

export const approvalBody = (plan: AccessChangePlanDocument, reviewed: AccessChangeReview, acknowledgements = reviewed.requiredAcknowledgements) => ({
  digest: plan.digest,
  reviewId: reviewed.reviewId,
  acknowledgements: [...acknowledgements],
});

export const approve = async (
  who: AccessChangePrincipal,
  plan: AccessChangePlanDocument,
  body: ReturnType<typeof approvalBody> & { linkClaimConfirmationDigest?: string },
  dispatcher = dispatcherOf(),
) => approveAccessChange(crowi, who, await reload(plan), body, dispatcher);

/** Approve, confirming the link-claim warning when the first answer asks for it. */
export async function approveConfirmingLinkClaims(
  who: AccessChangePrincipal,
  plan: AccessChangePlanDocument,
  body: ReturnType<typeof approvalBody>,
  dispatcher = dispatcherOf(),
) {
  const first = await approve(who, plan, body, dispatcher);
  if (!(first instanceof AccessChangeRefusal) || first.code !== 'DESTRUCTIVE_CONFIRMATION_REQUIRED') return first;
  return approve(who, plan, { ...body, linkClaimConfirmationDigest: first.details?.digest as string }, dispatcher);
}
