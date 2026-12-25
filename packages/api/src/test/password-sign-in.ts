/** Setup shared by the suites that drive the "password sign-in for administrators only" setting. */
import type { PasswordSignInScope } from '@crowi/api-contract';
import type { Types } from 'mongoose';

import { PASSWORD_SIGN_IN_SCOPE_KEY, REGISTRATION_METHODS_KEY } from 'src/auth/sign-in-policy';
import type { UserDocument } from 'src/models/user';
import { fakeAuthDriver, useAuthRegistry } from 'src/test/role-sync-fixtures';
import { crowi } from 'src/test/setup';
import { createTestUser } from 'src/test/test-helpers';

export const SIGN_IN_PASSWORD = 'correct horse 1!';

export const setPasswordSignInScope = (scope: PasswordSignInScope) => crowi.getConfigService().saveConfigValue('crowi', PASSWORD_SIGN_IN_SCOPE_KEY, scope);

/** Back to the defaults a wiki that never saved the setting has. */
export async function clearPasswordSignInSettings(): Promise<void> {
  await crowi.model('Config').deleteMany({ ns: 'crowi', key: { $in: [PASSWORD_SIGN_IN_SCOPE_KEY, REGISTRATION_METHODS_KEY] } });
  await crowi.getConfigService().load();
}

/** Registers these providers, configured and usable while the federated public URL is set. Undone by `jest.restoreAllMocks()`. */
export function useUsableProviders(...names: string[]): void {
  useAuthRegistry(
    crowi,
    Object.fromEntries(names.map((name) => [name, fakeAuthDriver({ buttonLabel: name, getClientConfig: () => ({ clientId: 'id', clientSecret: 'secret' }) })])),
  );
}

export const linkIdentity = (userId: Types.ObjectId, provider: string) =>
  crowi.model('UserIdentity').create({ userId, provider, providerUserId: `${provider}-${userId}` });

let sequence = 0;

/** An active account with a password, unless `password: false`. */
export async function createSignInUser(options: { admin?: boolean; password?: boolean; prefix?: string } = {}) {
  sequence += 1;
  const name = `${options.prefix ?? 'signin'}-${sequence}`;
  const { user, accessToken } = await createTestUser({ name, username: name, email: `${name}@example.com`, admin: options.admin });
  if (options.password !== false) {
    user.setPassword(SIGN_IN_PASSWORD);
    await user.save();
  }
  return { id: user._id, email: user.email, user: user as UserDocument, accessToken };
}
