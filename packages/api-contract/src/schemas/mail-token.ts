/**
 * Schema for the stateless, signed tokens embedded in transactional
 * email links (invite acceptance, account activation, password reset).
 *
 * The token is a JWT signed with `SECRET_TOKEN` under the
 * `crowi-mail-token` issuer (see `packages/api/src/util/mail-token.ts`),
 * so `exp` and signature are enforced by the JWT layer; the `purpose`
 * claim scopes a token to a single flow (an invite token can never be
 * replayed against the password-reset endpoint).
 */
import { z } from '@hono/zod-openapi';

export const MailTokenPurposeSchema = z.enum(['invite', 'activate', 'reset', 'email-change']);
export type MailTokenPurpose = z.infer<typeof MailTokenPurposeSchema>;

export const MailTokenPayloadSchema = z.object({
  purpose: MailTokenPurposeSchema,
  userId: z.string(),
  /** Target address. For `email-change` this is the NEW address. */
  email: z.string().email(),
  /**
   * For `email-change`: the account's email at issue time. The confirm
   * endpoint rejects the token unless it still matches, making the token
   * single-use (a stale token cannot revert a later change).
   */
  fromEmail: z.string().email().optional(),
  /**
   * For `reset`: the account's `passwordResetGeneration` at issue time.
   * Consuming the link increments that counter, so the token only matches
   * once — without it a reset JWT stays usable for its entire 1h TTL and
   * can be replayed by anyone who later reaches the link. Optional in the
   * schema because the other purposes don't carry it (and links minted
   * before the claim existed simply no longer match).
   */
  resetGeneration: z.number().int().nonnegative().optional(),
  /**
   * For `email-change`: the account's `authVersion` at issue time. The
   * confirm endpoint requires it to still match, so a pending address change
   * dies with the session that requested it — otherwise an attacker who
   * requested one before being evicted (admin reset, the owner changing
   * their password) could still confirm it afterwards and take over the
   * account's recovery address, undoing the very recovery action that
   * evicted them. `authVersion` rather than a dedicated counter because the
   * semantics wanted are exactly "the session that asked for this is gone",
   * and that is what every bump of it already means.
   */
  authVersion: z.number().int().nonnegative().optional(),
  /**
   * For `email-change`: the account's `emailChangeGeneration` at issue time.
   * Requesting a change increments it, so asking for a different address
   * supersedes any link still pending — which is what lets a user call off a
   * change they did not want (one an attacker started with a stolen session,
   * or one sent to a mistyped address). `authVersion` cannot serve this: it
   * means "the session that asked is gone", and bumping it on a mere request
   * would log the user out of their own account for editing their profile.
   * Optional in the schema for the same reason as the others — links minted
   * before the claim existed simply no longer match.
   */
  emailChangeGeneration: z.number().int().nonnegative().optional(),
  /**
   * For `activate`: the account's `activationGeneration` at issue time, the
   * single-use binding of the link. A missing claim reads as `0`, which is
   * what links minted before the claim existed match.
   */
  activationGeneration: z.number().int().nonnegative().optional(),
  // iat / exp are injected and verified by the JWT layer.
  iat: z.number().optional(),
  exp: z.number().optional(),
});
export type MailTokenPayload = z.infer<typeof MailTokenPayloadSchema>;
