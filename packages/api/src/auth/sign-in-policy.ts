/**
 * The two administrator settings that limit sign-in and registration (which providers are switched off,
 * and whether only external accounts may register) and every judgement made from them. Nothing else reads
 * these Config keys.
 */
import type { RegistrationMethods } from '@crowi/api-contract';
import type { AuthDriver, OAuth2AuthDriver, OidcAuthDriver } from '@crowi/plugin-api';
import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import { coerceStringArray, getCrowiConfigNamespace } from 'src/util/admin-config';

export const DISABLED_PROVIDERS_KEY = 'auth:disabledProviders';
export const REGISTRATION_METHODS_KEY = 'security:registrationMethods';

export type FederatedRouteDriver = OAuth2AuthDriver | OidcAuthDriver;

export const isFederatedDriver = (driver: AuthDriver | undefined): driver is FederatedRouteDriver => driver?.kind === 'oauth2' || driver?.kind === 'oidc';

/** A plugin that throws while its settings are read counts as not set up, so it cannot take the other providers down with it. */
export function hasClientConfig(driver: FederatedRouteDriver): boolean {
  try {
    return driver.getClientConfig() != null;
  } catch {
    return false;
  }
}

/** Names stay listed after their plugin is removed, so installing it again does not switch the provider back on. */
export function readDisabledProviders(crowi: Crowi): string[] {
  return coerceStringArray(getCrowiConfigNamespace(crowi)[DISABLED_PROVIDERS_KEY]);
}

export function isProviderDisabled(crowi: Crowi, name: string): boolean {
  return readDisabledProviders(crowi).includes(name);
}

export function readRegistrationMethods(crowi: Crowi): RegistrationMethods {
  return getCrowiConfigNamespace(crowi)[REGISTRATION_METHODS_KEY] === 'external-only' ? 'external-only' : 'all';
}

/** Registered, oauth2/oidc and with client settings, whether or not it is switched off. Starting a sign-in or a link must use the enabled one below. */
export function getConfiguredFederatedDriver(crowi: Crowi, name: string): FederatedRouteDriver | null {
  const driver = crowi.getPlugins().auth.get(name);
  return isFederatedDriver(driver) && hasClientConfig(driver) ? driver : null;
}

/** The provider people may sign in, register or link with. */
export function getEnabledFederatedDriver(crowi: Crowi, name: string): FederatedRouteDriver | null {
  return isProviderDisabled(crowi, name) ? null : getConfiguredFederatedDriver(crowi, name);
}

/** The providers a visitor can actually use, given the switched-off list `disabled`. */
export function listUsableProviderNames(crowi: Crowi, disabled: readonly string[] = readDisabledProviders(crowi)): string[] {
  if (!crowi.getFederatedAuthPublicUrls()) return [];
  return crowi
    .getPlugins()
    .auth.list()
    .map(({ driverName }) => driverName)
    .filter((name) => !disabled.includes(name) && getConfiguredFederatedDriver(crowi, name) !== null);
}

export function hasUsableProvider(crowi: Crowi, disabled?: readonly string[]): boolean {
  return listUsableProviderNames(crowi, disabled).length > 0;
}

export interface SignInDependency {
  linkedUsers: number;
  /** No password, and no other usable provider linked: switching this provider off leaves them no way in. */
  usersWithoutOtherSignIn: number;
}

/**
 * Per linked provider, how many active users depend on it, from one aggregation for all providers. Passkeys
 * are not counted: only an account with a password may sign in with one.
 */
export async function countSignInDependencies(crowi: Crowi, filter: { userId?: Types.ObjectId | string } = {}): Promise<Map<string, SignInDependency>> {
  const User = crowi.model('User');
  const rows = await crowi
    .model('UserIdentity')
    .aggregate<{ _id: { providers: string[]; hasPassword: boolean }; users: number }>([
      ...(filter.userId ? [{ $match: { userId: new Types.ObjectId(filter.userId) } }] : []),
      { $group: { _id: '$userId', providers: { $addToSet: '$provider' } } },
      { $lookup: { from: User.collection.name, localField: '_id', foreignField: '_id', as: 'user' } },
      { $unwind: '$user' },
      { $match: { 'user.status': User.STATUS_ACTIVE } },
      { $project: { providers: 1, hasPassword: { $gt: [{ $strLenCP: { $ifNull: ['$user.password', ''] } }, 0] } } },
      { $group: { _id: { providers: '$providers', hasPassword: '$hasPassword' }, users: { $sum: 1 } } },
    ]);

  const usable = new Set(listUsableProviderNames(crowi));
  const counts = new Map<string, SignInDependency>();
  for (const { _id, users } of rows) {
    for (const provider of _id.providers) {
      const count = counts.get(provider) ?? { linkedUsers: 0, usersWithoutOtherSignIn: 0 };
      count.linkedUsers += users;
      if (!_id.hasPassword && !_id.providers.some((other) => other !== provider && usable.has(other))) count.usersWithoutOtherSignIn += users;
      counts.set(provider, count);
    }
  }
  return counts;
}
