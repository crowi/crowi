import { type Scope, scopeSatisfies, type WsCredentialRef } from '@crowi/api-contract';
import type { Context } from 'hono';
import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import type { HonoAuthVariables } from 'src/hono/middleware/auth';
import { isTwoFactorExemptAmr, isTwoFactorSetupRequired } from 'src/service/two-factor-requirement';
import { isCurrentApiCredentialVersion, isCurrentAuthVersion } from 'src/util/jwt';

/**
 * The credential behind a realtime token: what the token carries so that the connection it opens can be closed once
 * that credential is revoked.
 */

/** Only call behind an auth middleware: it describes the credential that let this request through. */
export function credentialRefOf(c: Context<{ Variables: HonoAuthVariables }>): WsCredentialRef {
  const auth = c.get('authContext');
  if (auth.kind === 'pat') return { kind: 'pat', tokenId: auth.tokenId };
  if (auth.kind === 'oauth') return { kind: 'oauth', clientId: auth.clientId, expiresAt: auth.expiresAt, apiCredentialVersion: auth.apiCredentialVersion };
  // The middleware only admits a session of the user's current generation, so that is the token's generation too.
  return { kind: 'web', authVersion: c.get('user').authVersion ?? 0, ...(isTwoFactorExemptAmr(auth.amr) ? { secondFactor: true as const } : {}) };
}

/**
 * Whether `cred` is still valid for `userId` and `scope`, read from the primary. A failed read throws: the caller
 * treats it as unknown, never as `revoked`.
 *
 *   - the user must be active
 *   - `web`: the session generation has not moved (a session holds every scope), and the two-step verification
 *     requirement does not hold it back (`secondFactor` marks a sign-in it does not cover)
 *   - `pat`: the token row is neither revoked nor expired, still covers `scope` and carries the current API credential version
 *   - `oauth`: the access token has not expired and carries the current API credential version (its scopes are fixed
 *     and were checked when it was used)
 */
export async function checkWsCredential(crowi: Crowi, userId: string, cred: WsCredentialRef, scope: Scope): Promise<'live' | 'revoked'> {
  if (!Types.ObjectId.isValid(userId)) return 'revoked';
  const User = crowi.model('User');
  const user = await User.findOne({ _id: userId, status: User.STATUS_ACTIVE })
    .select('_id status authVersion apiCredentialVersion mfa.totp.enabledAt')
    .read('primary')
    .lean()
    .exec();
  if (!user) return 'revoked';

  if (cred.kind === 'web') {
    return isCurrentAuthVersion(cred.authVersion, user) && !isTwoFactorSetupRequired(crowi, user, cred.secondFactor === true) ? 'live' : 'revoked';
  }
  if (cred.kind === 'oauth') return Date.now() < cred.expiresAt * 1000 && isCurrentApiCredentialVersion(cred.apiCredentialVersion, user) ? 'live' : 'revoked';

  const token = await crowi
    .model('PersonalAccessToken')
    .findOne({ _id: cred.tokenId, userId, revokedAt: null, $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }] })
    .select('scopes apiCredentialVersion')
    .read('primary')
    .lean()
    .exec();
  return token && isCurrentApiCredentialVersion(token.apiCredentialVersion, user) && scopeSatisfies(scope, new Set(token.scopes)) ? 'live' : 'revoked';
}
