import type { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import { INITIAL_API_CREDENTIAL_VERSION } from 'src/util/jwt';

/** Pipeline expression for the next version: a row without the field counts as 1, so it still moves. */
export const NEXT_API_CREDENTIAL_VERSION = { $add: [{ $ifNull: ['$apiCredentialVersion', INITIAL_API_CREDENTIAL_VERSION] }, 1] };

/**
 * Ends every API credential the user holds (PATs, OAuth access / refresh
 * tokens, authorization and device codes, signed upload URLs) by moving
 * `User.apiCredentialVersion` past the value they carry. Web sessions are
 * governed by `authVersion` and are not affected. No credential row is
 * touched: the version is the authority.
 *
 * Returns the new version, or `null` when there is no such user.
 */
export async function raiseApiCredentialVersion(crowi: Crowi, userId: Types.ObjectId | string): Promise<number | null> {
  const updated = await crowi.model('User').findByIdAndUpdate(userId, [{ $set: { apiCredentialVersion: NEXT_API_CREDENTIAL_VERSION } }], {
    returnDocument: 'after',
    projection: { apiCredentialVersion: 1 },
    updatePipeline: true,
  });
  return updated?.apiCredentialVersion ?? null;
}
