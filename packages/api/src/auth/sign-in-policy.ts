/**
 * The administrator settings that limit sign-in and registration (which providers are switched off,
 * whether only external accounts may register, and whether only administrators may sign in with a
 * password) and every judgement made from them. Nothing else reads these Config keys.
 */
import type { PasswordSignInScope, RegistrationMethods } from '@crowi/api-contract';
import type { AuthDriver, OAuth2AuthDriver, OidcAuthDriver } from '@crowi/plugin-api';
import { Types } from 'mongoose';

import type Crowi from 'src/crowi';
import type { UserDocument } from 'src/models/user';
import { resolvePasskeyCapability } from 'src/service/passkey-capability';
import { coerceStringArray, getCrowiConfigNamespace } from 'src/util/admin-config';

export const DISABLED_PROVIDERS_KEY = 'auth:disabledProviders';
export const REGISTRATION_METHODS_KEY = 'security:registrationMethods';
export const PASSWORD_SIGN_IN_SCOPE_KEY = 'auth:passwordSignInScope';

/** `amr` marker of a password session that may only set up a sign-in method. */
export const PASSWORD_SETUP_AMR = 'password_setup';

export type { PasswordSignInScope };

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

/**
 * Only a missing or `null` value means everyone. Anything else that is not one of the two values fails
 * loudly, so a damaged row can neither lock people out nor silently open password sign-in again.
 */
export function readPasswordSignInScope(crowi: Crowi): PasswordSignInScope {
  if (!crowi.getConfig()) throw new Error(`${PASSWORD_SIGN_IN_SCOPE_KEY} cannot be read: the configuration is not loaded`);
  const value = getCrowiConfigNamespace(crowi)[PASSWORD_SIGN_IN_SCOPE_KEY];
  if (value === undefined || value === null) return 'all';
  if (value === 'all' || value === 'admins-only') return value;
  throw new Error(`${PASSWORD_SIGN_IN_SCOPE_KEY} holds a value that is neither "all" nor "admins-only"`);
}

export const isPasswordSignInAdminOnly = (crowi: Crowi): boolean => readPasswordSignInScope(crowi) === 'admins-only';

export type UsableSignInMethods = { providers: { name: string; buttonLabel: string; iconUrl?: string }[]; passkey: boolean };

/** The ways `userId` can sign in other than with a password. */
export async function listUsableSignInMethods(crowi: Crowi, userId: Types.ObjectId): Promise<UsableSignInMethods> {
  const usable = listUsableProviderNames(crowi);
  const linked = usable.length === 0 ? [] : await crowi.model('UserIdentity').find({ userId, provider: { $in: usable } }, { provider: 1 });
  const providers = linked
    .map(({ provider }) => provider)
    .sort((a, b) => a.localeCompare(b))
    .flatMap((name) => {
      const driver = getEnabledFederatedDriver(crowi, name);
      return driver ? [{ name, buttonLabel: driver.buttonLabel, iconUrl: driver.iconUrl }] : [];
    });
  const capability = resolvePasskeyCapability(crowi);
  const passkey = capability.available && (await crowi.model('User').exists({ _id: userId, 'mfa.passkeys.rpId': capability.rpId })) !== null;
  return { providers, passkey };
}

/** Active non-administrators with neither a usable external account nor a passkey of the current RP ID. */
export async function countUsersWithoutSignInMethod(crowi: Crowi): Promise<number> {
  const User = crowi.model('User');
  const capability = resolvePasskeyCapability(crowi);
  const [row] = await User.aggregate<{ users: number }>([
    { $match: { status: User.STATUS_ACTIVE, admin: { $ne: true }, ...(capability.available ? { 'mfa.passkeys.rpId': { $ne: capability.rpId } } : {}) } },
    { $lookup: { from: crowi.model('UserIdentity').collection.name, localField: '_id', foreignField: 'userId', as: 'identities' } },
    { $match: { 'identities.provider': { $nin: listUsableProviderNames(crowi) } } },
    { $count: 'users' },
  ]);
  return row?.users ?? 0;
}

/** Active administrators without a password hash: they could not sign in with one. */
export async function countAdminsWithoutPassword(crowi: Crowi): Promise<number> {
  const User = crowi.model('User');
  return User.countDocuments({ status: User.STATUS_ACTIVE, admin: true, password: { $in: [null, ''] } }).exec();
}

export type InteractiveSessionOutcome = { kind: 'tokens'; amr: string[]; signInSetupRequired?: true } | { kind: 'no-session' };

/**
 * What an operation that would sign `user` in with a password may issue, judged from the user as it is
 * after the operation. Administrators and an open scope are answered before anything else is read.
 */
export async function resolveInteractiveSessionOutcome(crowi: Crowi, user: UserDocument, baseAmr: readonly string[]): Promise<InteractiveSessionOutcome> {
  if (user.admin || !isPasswordSignInAdminOnly(crowi)) return { kind: 'tokens', amr: [...baseAmr] };
  const { providers, passkey } = await listUsableSignInMethods(crowi, user._id as Types.ObjectId);
  if (providers.length > 0 || passkey) return { kind: 'no-session' };
  return { kind: 'tokens', amr: [...new Set([...baseAmr, PASSWORD_SETUP_AMR])], signInSetupRequired: true };
}

export const isSignInMethodSetupAmr = (amr: readonly string[] | undefined): boolean => (amr ?? []).includes(PASSWORD_SETUP_AMR);

/** The only routes a sign-in method setup session may call; `[^/]+` stands for exactly one path segment. */
const SIGN_IN_SETUP_ROUTES: readonly RegExp[] = [
  /^GET \/auth\/me$/,
  /^POST \/auth\/logout$/,
  /^GET \/me$/,
  /^GET \/me\/passkeys$/,
  /^POST \/me\/passkeys\/registration\/(start|authorize|finish|cancel)$/,
  /^GET \/auth\/providers\/identities$/,
  /^POST \/auth\/providers\/[^/]+\/link-start$/,
  /^(GET|POST) \/auth\/providers\/[^/]+\/link-completions\/[^/]+$/,
];

/** Whether such a session may call `method path` (the path without the `/api` prefix). */
export const isSignInMethodSetupRoute = (method: string, path: string): boolean => SIGN_IN_SETUP_ROUTES.some((route) => route.test(`${method} ${path}`));
