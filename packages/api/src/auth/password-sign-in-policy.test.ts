import { Types } from 'mongoose';
import type { UserDocument } from 'src/models/user';
import { fakeAuthDriver, useAuthRegistry } from 'src/test/role-sync-fixtures';
import { crowi } from 'src/test/setup';

import {
  countAdminsWithoutPassword,
  countUsersWithoutSignInMethod,
  isPasswordSignInAdminOnly,
  isSignInMethodSetupAmr,
  isSignInMethodSetupRoute,
  listUsableSignInMethods,
  PASSWORD_SIGN_IN_SCOPE_KEY,
  readPasswordSignInScope,
  resolveInteractiveSessionOutcome,
} from './sign-in-policy';

const RP_ID = 'wiki.example.com';
const configured = () => ({ clientId: 'id', clientSecret: 'secret' });

describe('password sign-in policy', () => {
  let previousUrls: typeof crowi.federatedAuthPublicUrls;
  let seq = 0;

  const setScope = (raw: string) =>
    crowi
      .model('Config')
      .updateOne({ ns: 'crowi', key: PASSWORD_SIGN_IN_SCOPE_KEY }, { $set: { value: raw } }, { upsert: true })
      .exec()
      .then(() => crowi.getConfigService().load());

  const addUser = async (input: { admin?: boolean; status?: number; password?: string | null; providers?: string[]; rpId?: string } = {}) => {
    const User = crowi.model('User');
    const id = new Types.ObjectId();
    const n = ++seq;
    await User.collection.insertOne({
      _id: id,
      username: `policy-${n}`,
      email: `policy-${n}@example.com`,
      status: input.status ?? User.STATUS_ACTIVE,
      admin: input.admin ?? false,
      ...(input.password === null ? {} : { password: input.password ?? 'hash' }),
      ...(input.rpId ? { mfa: { passkeys: [{ rpId: input.rpId, credentialId: `cred-${n}` }] } } : {}),
    });
    for (const provider of input.providers ?? []) {
      await crowi.model('UserIdentity').create({ userId: id, provider, providerUserId: `sub-${n}-${provider}` });
    }
    return id;
  };
  const asUser = (id: Types.ObjectId, admin = false) => ({ _id: id, admin }) as unknown as UserDocument;

  beforeAll(() => {
    previousUrls = crowi.federatedAuthPublicUrls;
  });

  beforeEach(() => {
    crowi.federatedAuthPublicUrls = { webUrl: `https://${RP_ID}`, apiUrl: `https://${RP_ID}` };
    useAuthRegistry(crowi, {
      zeta: fakeAuthDriver({ buttonLabel: 'Zeta', getClientConfig: configured }),
      alpha: fakeAuthDriver({ buttonLabel: 'Alpha', iconUrl: 'https://idp.example.com/a.png', getClientConfig: configured }),
      unready: fakeAuthDriver({ buttonLabel: 'Unready', getClientConfig: () => null }),
    });
  });

  afterEach(async () => {
    await Promise.all([crowi.model('User').deleteMany({ username: /^policy-/ }), crowi.model('UserIdentity').deleteMany({})]);
    await crowi.model('Config').deleteMany({ ns: 'crowi', key: { $in: [PASSWORD_SIGN_IN_SCOPE_KEY, 'auth:disabledProviders'] } });
    await crowi.getConfigService().load();
  });

  afterAll(() => {
    crowi.federatedAuthPublicUrls = previousUrls;
  });

  it('reads no key and null as everyone, the two values as stored, and refuses anything else', async () => {
    expect(readPasswordSignInScope(crowi)).toBe('all');
    await setScope('null');
    expect(readPasswordSignInScope(crowi)).toBe('all');
    await setScope('"all"');
    expect(isPasswordSignInAdminOnly(crowi)).toBe(false);
    await setScope('"admins-only"');
    expect(readPasswordSignInScope(crowi)).toBe('admins-only');
    expect(isPasswordSignInAdminOnly(crowi)).toBe(true);
    for (const raw of ['"true"', '1', 'false', '""', '["admins-only"]', '{}']) {
      await setScope(raw);
      expect(() => readPasswordSignInScope(crowi)).toThrow(/auth:passwordSignInScope/);
    }
    const spy = jest.spyOn(crowi, 'getConfig').mockReturnValue(undefined as never);
    expect(() => readPasswordSignInScope(crowi)).toThrow();
    spy.mockRestore();
  });

  it('lists only the linked providers that are usable, and a passkey only of the current RP ID', async () => {
    const id = await addUser({ providers: ['zeta', 'alpha', 'unready', 'removed'], rpId: RP_ID });
    expect(await listUsableSignInMethods(crowi, id)).toEqual({
      providers: [
        { name: 'alpha', buttonLabel: 'Alpha', iconUrl: 'https://idp.example.com/a.png' },
        { name: 'zeta', buttonLabel: 'Zeta', iconUrl: undefined },
      ],
      passkey: true,
    });

    await crowi.getConfigService().saveConfigValue('crowi', 'auth:disabledProviders', ['alpha']);
    expect((await listUsableSignInMethods(crowi, id)).providers.map((provider) => provider.name)).toEqual(['zeta']);

    const other = await addUser({ rpId: 'old.example.com' });
    expect(await listUsableSignInMethods(crowi, other)).toEqual({ providers: [], passkey: false });
    crowi.federatedAuthPublicUrls = null;
    expect(await listUsableSignInMethods(crowi, id)).toEqual({ providers: [], passkey: false });
  });

  it('counts active non-administrators with no usable external account and no current passkey', async () => {
    const before = await countUsersWithoutSignInMethod(crowi);
    await addUser();
    await addUser({ providers: ['unready'] });
    await addUser({ rpId: 'old.example.com' });
    await addUser({ providers: ['zeta'] });
    await addUser({ rpId: RP_ID });
    await addUser({ admin: true });
    await addUser({ status: crowi.model('User').STATUS_SUSPENDED });
    expect(await countUsersWithoutSignInMethod(crowi)).toBe(before + 3);

    crowi.federatedAuthPublicUrls = { webUrl: 'http://192.0.2.1', apiUrl: 'http://192.0.2.1' };
    // No passkey can be used here, so the account holding only one is counted too.
    expect(await countUsersWithoutSignInMethod(crowi)).toBe(before + 4);
  });

  it('counts active administrators without a password hash', async () => {
    const before = await countAdminsWithoutPassword(crowi);
    await addUser({ admin: true, password: null });
    await addUser({ admin: true, password: '' });
    await addUser({ admin: true });
    await addUser({ password: null });
    await addUser({ admin: true, password: null, status: crowi.model('User').STATUS_SUSPENDED });
    expect(await countAdminsWithoutPassword(crowi)).toBe(before + 2);
  });

  describe('resolveInteractiveSessionOutcome', () => {
    it('gives an ordinary session to everyone while the scope is all, without reading identities', async () => {
      const id = await addUser({ providers: ['zeta'] });
      const find = jest.spyOn(crowi.model('UserIdentity'), 'find');
      expect(await resolveInteractiveSessionOutcome(crowi, asUser(id), ['pwd'])).toEqual({ kind: 'tokens', amr: ['pwd'] });
      expect(find).not.toHaveBeenCalled();
      find.mockRestore();
    });

    it('does not even read the scope for an administrator', async () => {
      await setScope('"broken"');
      const id = await addUser({ admin: true, providers: ['zeta'] });
      expect(await resolveInteractiveSessionOutcome(crowi, asUser(id, true), ['pwd'])).toEqual({ kind: 'tokens', amr: ['pwd'] });
      await expect(resolveInteractiveSessionOutcome(crowi, asUser(id), ['pwd'])).rejects.toThrow();
    });

    it('gives no session to a non-administrator with another way in, and a setup session to one without', async () => {
      await setScope('"admins-only"');
      const withProvider = await addUser({ providers: ['zeta'] });
      const withPasskey = await addUser({ rpId: RP_ID });
      const without = await addUser({ rpId: 'old.example.com' });
      expect(await resolveInteractiveSessionOutcome(crowi, asUser(withProvider), ['pwd'])).toEqual({ kind: 'no-session' });
      expect(await resolveInteractiveSessionOutcome(crowi, asUser(withPasskey), ['pwd'])).toEqual({ kind: 'no-session' });
      expect(await resolveInteractiveSessionOutcome(crowi, asUser(without), ['invite'])).toEqual({
        kind: 'tokens',
        amr: ['invite', 'password_setup'],
        signInSetupRequired: true,
      });
    });
  });

  it('recognises the setup marker', () => {
    expect(isSignInMethodSetupAmr(['pwd', 'password_setup'])).toBe(true);
    expect(isSignInMethodSetupAmr(['pwd'])).toBe(false);
    expect(isSignInMethodSetupAmr(undefined)).toBe(false);
  });

  it.each([
    ['GET', '/auth/me'],
    ['POST', '/auth/logout'],
    ['GET', '/me'],
    ['GET', '/me/passkeys'],
    ['POST', '/me/passkeys/registration/start'],
    ['POST', '/me/passkeys/registration/authorize'],
    ['POST', '/me/passkeys/registration/finish'],
    ['POST', '/me/passkeys/registration/cancel'],
    ['GET', '/auth/providers/identities'],
    ['POST', '/auth/providers/google/link-start'],
    ['GET', '/auth/providers/google/link-completions/abc'],
    ['POST', '/auth/providers/google/link-completions/abc'],
  ])('lets a setup session call %s %s', (method, path) => {
    expect(isSignInMethodSetupRoute(method, path)).toBe(true);
  });

  it.each([
    ['PUT', '/me'],
    ['GET', '/me/'],
    ['GET', '/auth/me/x'],
    ['PATCH', '/me/passkeys/1'],
    ['DELETE', '/me/passkeys/1'],
    ['GET', '/me/passkeys/registration/start'],
    ['PUT', '/me/password'],
    ['GET', '/me/two-factor'],
    ['DELETE', '/auth/providers/google/identity'],
    ['POST', '/auth/providers/google/link-start/x'],
    ['POST', '/auth/providers/a/b/link-start'],
    ['POST', '/auth/providers//link-start'],
    ['GET', '/auth/providers/google/link-completions'],
    ['GET', '/auth/providers/google/link-completions/a/b'],
    ['GET', '/x/auth/me'],
    ['GET', '/pages'],
  ])('refuses %s %s', (method, path) => {
    expect(isSignInMethodSetupRoute(method, path)).toBe(false);
  });
});
