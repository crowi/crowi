/**
 * What an administrator's test sign-in reports (RFC-0028 §6.1), built from the outcome of the provider
 * exchange. Reads only.
 *
 * The result carries ids, the administrator's own mapping labels, Crowi Role names and fixed reason codes.
 * Never a token, a provider response, a plugin's rejection reason, a display name, an email address or the
 * list of roles the provider reported.
 */
import type { AuthTestSignInResult } from '@crowi/api-contract';
import type { AuthDriver } from '@crowi/plugin-api';
import { Types } from 'mongoose';
import { normalizeExternalMemberLookup } from 'src/auth/external-member-directory';
import { classifyExternalRoles, isRoleSyncingDriver, normalizeExternalRoles } from 'src/auth/external-roles';
import type Crowi from 'src/crowi';
import type { ExchangeProviderProfileOutcome } from 'src/hono/handlers/federated-auth';
import { comparePrincipalKeys, objectIdHex } from 'src/models/page-access-canonical';
import { readAllActiveRoles } from 'src/models/role';
import { readProviderMappings } from 'src/models/role-external-key';
import { planExternalRoleSync } from 'src/service/page-access/external-role-sync';
import { createLogger } from 'src/util/logger';

export const AUTH_TEST_MAPPING_ITEMS_MAX = 1000;

const PROVIDER_USER_ID_MAX = 256;

/** `idp-error`: the provider sent the browser back with an error or without a code, so nothing was exchanged. */
export type AuthTestExchangeInput = { kind: 'idp-error' } | ExchangeProviderProfileOutcome;

type Held = ReadonlySet<string> | null;
type Group = AuthTestSignInResult['group'];
type Roles = NonNullable<AuthTestSignInResult['roles']>;
type RoleChange = Extract<Roles, { status: 'preview' }>['items'][number]['change'];

function exchangeRow(exchange: AuthTestExchangeInput): AuthTestSignInResult['exchange'] {
  if ('kind' in exchange) return { status: 'failed', reason: 'idp_error' };
  if (exchange.ok || exchange.reason === 'profile_rejected') return { status: 'passed' };
  return { status: 'failed', reason: exchange.reason === 'invalid_state' ? 'provider_unconfigured' : exchange.reason };
}

function profileRow(exchange: AuthTestExchangeInput): AuthTestSignInResult['profile'] {
  if ('kind' in exchange) return { status: 'not-run' };
  if (!exchange.ok) return { status: exchange.reason === 'profile_rejected' ? 'rejected' : 'not-run' };
  const { providerUserId, email } = exchange.profile;
  return {
    status: 'accepted',
    providerUserId: providerUserId.length > PROVIDER_USER_ID_MAX ? null : providerUserId,
    email: email ? 'verified' : 'absent',
  };
}

export async function buildAuthTestSignInResult(
  crowi: Crowi,
  input: { provider: string; driver: AuthDriver; adminUserId: Types.ObjectId | string; exchange: AuthTestExchangeInput },
): Promise<AuthTestSignInResult> {
  const { provider, driver, exchange } = input;
  const inspection = 'kind' in exchange ? undefined : exchange.inspection;
  const profile = 'kind' in exchange || !exchange.ok ? null : exchange.profile;

  const lookup = inspection?.group === undefined ? null : normalizeExternalMemberLookup(inspection.group);
  let group: Group = null;
  if (lookup?.kind === 'member') group = { status: 'member', gate: lookup.gate };
  else if (lookup?.kind === 'not-a-member') group = { status: 'not-a-member' };
  else if (lookup?.kind === 'failed') group = { status: 'failed', reason: lookup.reason };

  let held: Held = null;
  if (lookup?.kind === 'member') held = new Set(lookup.externalRoles);
  else if (profile) {
    const report = normalizeExternalRoles(profile.externalRoles);
    if (report.kind === 'report') held = new Set(report.roles);
  }
  const holds = (externalId: string): boolean | null => (held ? held.has(externalId) : null);

  const required = normalizeExternalRoles(inspection?.requiredExternalRoles);
  const requiredRoles =
    required.kind === 'report' && required.roles.length > 0
      ? {
          allowed: held ? required.roles.some((externalId) => held.has(externalId)) : null,
          items: required.roles.map((externalId) => ({ externalId, held: holds(externalId) })),
        }
      : null;

  let mappings: AuthTestSignInResult['mappings'] = null;
  let roles: AuthTestSignInResult['roles'] = null;
  if (isRoleSyncingDriver(driver)) {
    const rows = await readProviderMappings(crowi, provider);
    mappings = {
      items: rows.slice(0, AUTH_TEST_MAPPING_ITEMS_MAX).map(({ roleId, externalId, label }) => ({
        externalId,
        label,
        roleId: objectIdHex(roleId),
        held: holds(externalId),
      })),
      truncated: rows.length > AUTH_TEST_MAPPING_ITEMS_MAX,
    };

    if (!profile) roles = { status: 'not-applied', reason: 'sign-in-refused' };
    else {
      const report = classifyExternalRoles(driver, profile.externalRoles);
      if (report.kind === 'absent') roles = { status: 'not-applied', reason: 'no-report' };
      else if (report.kind === 'invalid') roles = { status: 'not-applied', reason: 'invalid-report' };
      else roles = await previewRoles(crowi, { provider, userId: new Types.ObjectId(input.adminUserId), reported: report.roles });
    }
  }

  return { provider, exchange: exchangeRow(exchange), profile: profileRow(exchange), group, requiredRoles, mappings, roles };
}

/** What a sign-in with this report would do to `userId`'s memberships right now. */
async function previewRoles(crowi: Crowi, input: { provider: string; userId: Types.ObjectId; reported: readonly string[] }): Promise<Roles> {
  try {
    const plan = await planExternalRoleSync(crowi, input);
    const limited = new Set(plan.limited);
    const additions = new Set(plan.additions);
    const removals = new Set(plan.removals);
    const desired = new Set(plan.desired);
    const changeOf = (roleId: string): RoleChange => {
      if (limited.has(roleId)) return 'refused-limit';
      if (additions.has(roleId)) return 'join';
      if (removals.has(roleId)) return 'leave';
      return desired.has(roleId) ? 'keep' : 'stay-out';
    };
    const changes = new Map<string, RoleChange>([
      ...plan.owned.map(({ roleId }) => [roleId, changeOf(roleId)] as const),
      ...plan.conflicted.map((roleId) => [roleId, 'conflicted'] as const),
    ]);
    const roleIds = [...changes.keys()].sort(comparePrincipalKeys);
    const names = new Map(
      (
        await readAllActiveRoles(
          crowi,
          roleIds.map((roleId) => new Types.ObjectId(roleId)),
        )
      ).map((role) => [objectIdHex(role._id), role.displayName]),
    );
    return {
      status: 'preview',
      // A Role deactivated between the two reads has no name left to show.
      items: roleIds.flatMap((roleId) => {
        const roleName = names.get(roleId);
        return roleName === undefined ? [] : [{ roleId, roleName, change: changes.get(roleId) as RoleChange }];
      }),
    };
  } catch (err) {
    createLogger('crowi:service:auth-test-sign-in').warn('test sign-in role preview failed', {
      provider: input.provider,
      errorName: err instanceof Error ? err.name : typeof err,
    });
    return { status: 'not-applied', reason: 'plan-failed' };
  }
}
