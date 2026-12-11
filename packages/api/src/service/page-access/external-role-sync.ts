/**
 * Applying an auth provider's external role report to the memberships of the Roles it owns (RFC-0028 §7).
 */
import type { Types } from 'mongoose';
import { canonicalJson, sha256Hex } from 'src/models/authorization-model-support';
import { objectIdHex } from 'src/models/page-access-canonical';

/** The idempotency keys of sync operations live in this namespace; a raw request never gets to use it. */
export const EXTERNAL_SYNC_KEY_PREFIX = 'extsync_';

/** The one-off event a sync runs for. */
export type ExternalRoleSyncScope =
  | { kind: 'sign-in'; stateValue: string }
  | { kind: 'registration'; registrationId: string }
  | { kind: 'unlink'; identityId: string };

/**
 * A key replays its stored result, so it is built from nothing but the event, the Role and the action. It is
 * hashed so that the OAuth state value is never stored on the operation row.
 */
export function externalSyncIdempotencyKey(input: {
  provider: string;
  scope: ExternalRoleSyncScope;
  roleId: Types.ObjectId;
  action: 'add' | 'remove';
}): string {
  const { provider, scope, roleId, action } = input;
  return `${EXTERNAL_SYNC_KEY_PREFIX}${sha256Hex(canonicalJson({ v: 1, provider, scope, roleId: objectIdHex(roleId), action }))}`;
}
