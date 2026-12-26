/**
 * The boundary an auth driver's external role report (`AuthProfile.externalRoles`) crosses before core
 * acts on it (RFC-0028 §5).
 */
import type { AuthDriver, OAuth2AuthDriver, OidcAuthDriver } from '@crowi/plugin-api';

/** Entries a report may carry, counted before duplicates are folded. */
export const EXTERNAL_ROLES_MAX = 250;

/** A provider's role id: 1-256 printable ASCII characters, no spaces. */
export const EXTERNAL_ID_PATTERN = /^[\x21-\x7e]{1,256}$/;

/** Registration names a role-syncing driver may use. Every match is also a valid external-key provider. */
export const ROLE_SYNC_PROVIDER_NAME = /^[a-z0-9][a-z0-9-]{0,49}$/;

/**
 * `absent` changes nothing; a `report` with no roles means the user holds none. `invalid` also changes
 * nothing, and is told apart so the caller can warn about it.
 */
export type ExternalRoleReport = { kind: 'absent' } | { kind: 'report'; roles: string[] } | { kind: 'invalid' };

/**
 * One bad entry invalidates the whole report: dropping or truncating it would leave a shorter list that
 * reads as a real report and removes memberships.
 */
export function normalizeExternalRoles(raw: unknown): ExternalRoleReport {
  if (raw === undefined) return { kind: 'absent' };
  if (!Array.isArray(raw) || raw.length > EXTERNAL_ROLES_MAX) return { kind: 'invalid' };

  const roles = new Set<string>();
  for (const role of raw) {
    if (typeof role !== 'string' || !EXTERNAL_ID_PATTERN.test(role)) return { kind: 'invalid' };
    roles.add(role);
  }
  return { kind: 'report', roles: [...roles] };
}

export function isRoleSyncingDriver(driver: AuthDriver | undefined): driver is (OAuth2AuthDriver | OidcAuthDriver) & { syncsExternalRoles: true } {
  return (driver?.kind === 'oauth2' || driver?.kind === 'oidc') && driver.syncsExternalRoles === true;
}

/** `normalizeExternalRoles` for a driver's report; a driver that did not declare role sync reports nothing. */
export function classifyExternalRoles(driver: AuthDriver | undefined, raw: unknown): ExternalRoleReport {
  return isRoleSyncingDriver(driver) ? normalizeExternalRoles(raw) : { kind: 'absent' };
}
