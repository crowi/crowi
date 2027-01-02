/**
 * The eight authorization models, plus four records that sit behind the same boundary: the
 * administrators-only audit trail, the evidence of external-key writes, the external-key mappings and the
 * record of a data import run.
 * The eight hold who may read and change every page. The audit trail and the write evidence are not
 * authority, but must not be readable or writable by a plugin either. A mapping (`RoleExternalKey`)
 * decides which Roles a provider's sign-in reports put a user into, so a plugin that could write one
 * would bypass authorization. An import run (`ImportRun`) carries the claim that keeps two imports from writing
 * at once, so a plugin that could write one would break that. No plugin may be handed any of the twelve through
 * `ctx.model()` even when its `modelAccess` names it.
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
  'RoleExternalKey',
  'ImportRun',
]);

export function isAuthorizationModel(name: string): boolean {
  return AUTHORIZATION_MODEL_NAMES.has(name);
}

/** Sorted, comma-joined list of denied model names — used in error messages. */
export function authorizationModelNamesList(): string {
  return [...AUTHORIZATION_MODEL_NAMES].sort().join(', ');
}
