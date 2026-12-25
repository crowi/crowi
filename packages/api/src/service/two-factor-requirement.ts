/**
 * The wiki-wide requirement that whoever signs in with a password uses two-step verification: the switch, the rule
 * each web session is held to, and the only endpoints a session that has not yet met it may use.
 */
import type Crowi from 'src/crowi';
import type { UserDocument } from 'src/models/user';
import { isTotpEnabled } from 'src/models/user-authentication-state';
import { coerceBoolean, getCrowiConfigNamespace } from 'src/util/admin-config';

const CONFIG_NAMESPACE = 'crowi';
const CONFIG_KEY = 'security:twoFactorRequired';

/**
 * `amr` values of a sign-in the requirement does not cover: a passkey, or an external service. `otp` and `recovery` are
 * deliberately absent — a password reset also issues `recovery` as its first factor, so it proves no second one, and a
 * session that did pass a code belongs to an account with two-step verification on.
 */
const EXEMPT_AMR: readonly string[] = ['webauthn', 'hwk', 'swk', 'ext'];

const SETUP_ROUTES: ReadonlySet<string> = new Set([
  'GET /auth/me',
  'POST /auth/logout',
  'GET /me/two-factor',
  'POST /me/two-factor/setup',
  'POST /me/two-factor/setup/confirm',
]);

export const isTwoFactorRequired = (crowi: Crowi): boolean => coerceBoolean(getCrowiConfigNamespace(crowi)[CONFIG_KEY]);

export const isTwoFactorExemptAmr = (amr: readonly string[] | undefined): boolean => (amr ?? []).some((method) => EXEMPT_AMR.includes(method));

/** Whether a web session of `user` has to set two-step verification up before doing anything else. */
export const isTwoFactorSetupRequired = (crowi: Crowi, user: Pick<UserDocument, 'mfa'>, exempt: boolean): boolean =>
  isTwoFactorRequired(crowi) && !exempt && !isTotpEnabled(user);

/** Whether such a session may still call `method path`. */
export const isTwoFactorSetupRoute = (method: string, path: string): boolean => SETUP_ROUTES.has(`${method} ${path}`);

/** Active accounts that will be asked to set it up when they next sign in with their password. */
export const countUsersToBeAsked = (crowi: Crowi): Promise<number> => {
  const User = crowi.model('User');
  return User.countDocuments({ status: User.STATUS_ACTIVE, password: { $nin: [null, ''] }, 'mfa.totp.enabledAt': null }).exec();
};

/** For the operator's command: writes the database only, so it works without the api and without the loaded config. */
export const turnOffTwoFactorRequirement = async (crowi: Crowi): Promise<void> => {
  await crowi.model('Config').updateConfig(CONFIG_NAMESPACE, CONFIG_KEY, false as unknown as string);
};

export const saveTwoFactorRequirement = async (crowi: Crowi, required: boolean): Promise<void> => {
  await crowi.getConfigService().saveConfigValue(CONFIG_NAMESPACE, CONFIG_KEY, required);
};
