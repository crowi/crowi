/**
 * The eight authorization models, plus two private records that sit behind the same boundary: the
 * administrators-only audit trail and the evidence of external-key writes. The eight hold who may read
 * and change every page; the two are not authority, but must not be readable or writable by a plugin
 * either. No plugin may be handed any of them through `ctx.model()` even when its `modelAccess` names
 * it. Kept as one constant, with the same shape as `credential-vault-models.ts`, so the runtime denial
 * and the first-party source gate share a single list.
 *
 * `RoleExternalKey` is deliberately absent: it confers no access and is an ordinary registered model.
 */
export const AUTHORIZATION_MODEL_NAMES: ReadonlySet<string> = new Set([
  'Role',
  'RoleMembership',
  'PageAccessPolicy',
  'PageAccessSnapshotManifest',
  'PageAccessGrant',
  'PageLinkClaim',
  'UserAuthorizationState',
  'AuthorizationOperation',
  'AuthorizationAuditEvent',
  'RoleExternalKeyWriteState',
]);

export function isAuthorizationModel(name: string): boolean {
  return AUTHORIZATION_MODEL_NAMES.has(name);
}

/** Sorted, comma-joined list of denied model names — used in error messages. */
export function authorizationModelNamesList(): string {
  return [...AUTHORIZATION_MODEL_NAMES].sort().join(', ');
}
