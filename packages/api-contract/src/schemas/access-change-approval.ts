import { z } from '@hono/zod-openapi';
import { PrincipalNamesSchema } from './admin/access';
import { ConfirmationDigestSchema } from './admin/roles';
import { AccessChangeDiffSchema, AccessChangeImpactSchema, AccessChangeRiskSchema } from './access-change-plans';

/**
 * Wire shapes of the Web review / approve / reject of a permission-change plan. Approve and resume answer with
 * `AccessChangePlanSchema`; the plan itself, its error envelope and its path parameter live in `access-change-plans`.
 * Every object is strict so an unknown field is a 400.
 */

const ObjectIdHexSchema = z.string().regex(/^[0-9a-f]{24}$/);
const IsoDateSchema = z.string().datetime();

/** A fact the approver must confirm. The server derives the exact set a review requires; the client cannot add or drop one. */
export const AccessChangeAcknowledgementSchema = z.enum([
  'scope-expands',
  'scope-contracts',
  'approver-loses-manage',
  'proposer-loses-manage',
  'inheritance-changes',
]);
export type AccessChangeAcknowledgement = z.infer<typeof AccessChangeAcknowledgementSchema>;

/** The evaluation re-run for the reviewing approver, stored as the plan's latest review. */
export const AccessChangeReviewSchema = z.strictObject({
  planId: ObjectIdHexSchema,
  digest: z.string(),
  reviewId: ObjectIdHexSchema,
  reviewDigest: z.string(),
  hasChanges: z.boolean(),
  diff: AccessChangeDiffSchema,
  impact: AccessChangeImpactSchema,
  risk: AccessChangeRiskSchema,
  approvable: z.boolean(),
  ...PrincipalNamesSchema.shape,
  requiredAcknowledgements: z.array(AccessChangeAcknowledgementSchema),
  validUntil: IsoDateSchema,
});
export type AccessChangeReview = z.infer<typeof AccessChangeReviewSchema>;

/** Approving names the proposal (`digest`) and the review (`reviewId`) it saw; it never carries a command, evidence or actor. */
export const AccessChangeApprovalRequestSchema = z.strictObject({
  digest: z.string(),
  reviewId: ObjectIdHexSchema,
  acknowledgements: z.array(AccessChangeAcknowledgementSchema).max(8),
  /** The `details.digest` of the `link-claims-retired` refusal this approval confirms. */
  linkClaimConfirmationDigest: ConfirmationDigestSchema.optional(),
});
export type AccessChangeApprovalRequest = z.infer<typeof AccessChangeApprovalRequestSchema>;

export const AccessChangeRejectRequestSchema = z.strictObject({ digest: z.string() });
export type AccessChangeRejectRequest = z.infer<typeof AccessChangeRejectRequestSchema>;

export const AccessChangeRejectionSchema = z.strictObject({
  planId: ObjectIdHexSchema,
  state: z.literal('rejected'),
});
export type AccessChangeRejection = z.infer<typeof AccessChangeRejectionSchema>;

export const AccessChangeEmptyRequestSchema = z.strictObject({});
