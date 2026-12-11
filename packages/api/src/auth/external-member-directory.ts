/**
 * Core's side of an auth driver's `memberDirectory` (RFC-0028 §7.8): which providers offer one, and the only
 * calls into it. The plugin is not trusted to keep the declared shapes, so whatever it throws or returns is
 * turned into one of them here before anything acts on it.
 */
import { ExternalDirectoryFailureReasonSchema } from '@crowi/api-contract';
import type { AuthDriver, ExternalDirectoryFailureReason, ExternalMemberDirectory, ExternalMemberLookup, ExternalRoleListResult } from '@crowi/plugin-api';
import type Crowi from 'src/crowi';
import { createLogger } from 'src/util/logger';
import { EXTERNAL_ID_PATTERN, isRoleSyncingDriver, normalizeExternalRoles } from './external-roles';

export const EXTERNAL_GROUP_ROLES_MAX = 250;

/** Counted in code points. */
const EXTERNAL_ROLE_NAME_MAX = 100;

type FederatedAuthDriver = Extract<AuthDriver, { kind: 'oauth2' | 'oidc' }>;

export interface AuthProviderInfo {
  name: string;
  plugin: string;
  kind: FederatedAuthDriver['kind'];
  buttonLabel: string;
  configured: boolean;
  syncsExternalRoles: boolean;
  directory: 'absent' | 'unconfigured' | 'configured';
}

/** A directory together with the name it is registered under, which is what its failures are logged against. */
export interface NamedMemberDirectory {
  provider: string;
  source: ExternalMemberDirectory;
}

export type ResolvedMemberDirectory =
  | { kind: 'unknown-provider' }
  | { kind: 'unavailable'; reason: 'not-role-syncing' | 'no-directory' | 'not-configured' }
  | { kind: 'ready'; driver: FederatedAuthDriver; directory: NamedMemberDirectory };

const isFederatedDriver = (driver: AuthDriver | undefined): driver is FederatedAuthDriver => driver?.kind === 'oauth2' || driver?.kind === 'oidc';

function isDirectoryConfigured(directory: ExternalMemberDirectory): boolean {
  try {
    return directory.isConfigured() === true;
  } catch {
    return false;
  }
}

function hasClientConfig(driver: FederatedAuthDriver): boolean {
  try {
    return driver.getClientConfig() != null;
  } catch {
    return false;
  }
}

/** Every registered redirect sign-in provider, in name order. Reaches no external service. */
export function listFederatedAuthProviders(crowi: Crowi): AuthProviderInfo[] {
  const { auth } = crowi.getPlugins();
  return auth
    .list()
    .sort((a, b) => (a.driverName < b.driverName ? -1 : 1))
    .flatMap(({ driverName, plugin }) => {
      const driver = auth.get(driverName);
      if (!isFederatedDriver(driver)) return [];
      const syncsExternalRoles = isRoleSyncingDriver(driver);
      let directory: AuthProviderInfo['directory'] = 'absent';
      if (syncsExternalRoles && driver.memberDirectory) {
        directory = isDirectoryConfigured(driver.memberDirectory) ? 'configured' : 'unconfigured';
      }
      return [
        { name: driverName, plugin, kind: driver.kind, buttonLabel: driver.buttonLabel, configured: hasClientConfig(driver), syncsExternalRoles, directory },
      ];
    });
}

export function resolveMemberDirectory(crowi: Crowi, name: string): ResolvedMemberDirectory {
  const driver = crowi.getPlugins().auth.get(name);
  if (!isFederatedDriver(driver)) return { kind: 'unknown-provider' };
  if (!isRoleSyncingDriver(driver)) return { kind: 'unavailable', reason: 'not-role-syncing' };
  const source = driver.memberDirectory;
  if (!source) return { kind: 'unavailable', reason: 'no-directory' };
  if (!isDirectoryConfigured(source)) return { kind: 'unavailable', reason: 'not-configured' };
  return { kind: 'ready', driver, directory: { provider: name, source } };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

const failed = (reason: ExternalDirectoryFailureReason) => ({ kind: 'failed' as const, reason });

const failureOf = (value: Record<string, unknown>) =>
  failed(ExternalDirectoryFailureReasonSchema.options.find((reason) => reason === value.reason) ?? 'malformed');

export function normalizeExternalMemberLookup(value: unknown): ExternalMemberLookup {
  if (!isRecord(value)) return failed('malformed');
  if (value.kind === 'not-a-member') return { kind: 'not-a-member' };
  if (value.kind === 'failed') return failureOf(value);
  if (value.kind !== 'member') return failed('malformed');
  const { externalRoles, gate } = value;
  if (gate !== 'admitted' && gate !== 'required-role-missing' && gate !== 'pending') return failed('malformed');
  const report = normalizeExternalRoles(externalRoles);
  if (report.kind !== 'report') return failed('malformed');
  return { kind: 'member', externalRoles: report.roles, gate };
}

export function normalizeExternalRoleList(value: unknown): ExternalRoleListResult {
  if (!isRecord(value)) return failed('malformed');
  if (value.kind === 'failed') return failureOf(value);
  if (value.kind !== 'ok' || !Array.isArray(value.roles) || value.roles.length > EXTERNAL_GROUP_ROLES_MAX) return failed('malformed');
  const roles: { id: string; name: string }[] = [];
  for (const role of value.roles) {
    if (!isRecord(role)) return failed('malformed');
    const { id, name } = role;
    if (typeof id !== 'string' || !EXTERNAL_ID_PATTERN.test(id)) return failed('malformed');
    if (typeof name !== 'string' || name === '' || Array.from(name).length > EXTERNAL_ROLE_NAME_MAX) return failed('malformed');
    roles.push({ id, name });
  }
  return { kind: 'ok', roles };
}

async function callDirectory<T extends ExternalMemberLookup | ExternalRoleListResult>(
  provider: string,
  operation: 'lookupMember' | 'listRoles',
  call: () => Promise<T>,
): Promise<T | ReturnType<typeof failed>> {
  let result: T | ReturnType<typeof failed>;
  try {
    result = await call();
  } catch {
    result = failed('unknown');
  }
  if (result.kind === 'failed') {
    createLogger('crowi:auth:external-member-directory').warn('external member directory lookup failed', { provider, operation, reason: result.reason });
  }
  return result;
}

export function lookupExternalMember({ provider, source }: NamedMemberDirectory, providerUserId: string): Promise<ExternalMemberLookup> {
  return callDirectory(provider, 'lookupMember', async () => normalizeExternalMemberLookup(await source.lookupMember(providerUserId)));
}

export function listExternalGroupRoles({ provider, source }: NamedMemberDirectory): Promise<ExternalRoleListResult> {
  return callDirectory(provider, 'listRoles', async () => normalizeExternalRoleList(await source.listRoles()));
}
