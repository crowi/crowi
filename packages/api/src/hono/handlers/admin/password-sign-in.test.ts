import mongoose from 'mongoose';
import request from 'supertest';

import { PASSWORD_SIGN_IN_SCOPE_KEY, REGISTRATION_METHODS_KEY } from 'src/auth/sign-in-policy';
import { listSecurityEvents } from 'src/models/security-event';
import { collectionOf } from 'src/test/authorization-fixtures';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { PASSKEY_ORIGIN, PASSKEY_RP_ID, usePublicWebUrl } from 'src/test/passkey-http';
import {
  clearPasswordSignInSettings,
  createSignInUser,
  linkIdentity,
  setPasswordSignInScope,
  SIGN_IN_PASSWORD,
  useUsableProviders,
} from 'src/test/password-sign-in';
import { app, crowi } from 'src/test/setup';
import { authHeaders } from 'src/test/test-helpers';

const PATH = '/api/admin/auth/password-sign-in';
/** Public URL on which no passkey can be used. */
const NO_PASSKEY_ORIGIN = 'http://192.0.2.1';

describe('Routes /api/admin/auth/password-sign-in (Hono)', () => {
  let configSnapshot: ConfigRow[];
  let previousUrls: typeof crowi.federatedAuthPublicUrls;
  let admin: Awaited<ReturnType<typeof createSignInUser>>;

  const get = () => request(app).get(PATH).set(authHeaders(admin.accessToken));
  const put = (scope: 'all' | 'admins-only') => request(app).put(PATH).set(authHeaders(admin.accessToken)).send({ scope });
  const stored = async () => {
    const rows = await crowi
      .model('Config')
      .find({ ns: 'crowi', key: { $in: [PASSWORD_SIGN_IN_SCOPE_KEY, REGISTRATION_METHODS_KEY] } })
      .lean()
      .exec();
    return Object.fromEntries(rows.map((row) => [row.key, JSON.parse(row.value as string)]));
  };
  const events = async () => (await listSecurityEvents(crowi, { userId: admin.id, limit: 100 })).filter((event) => event.kind.startsWith('password_sign_in.'));
  const addAdminWithoutPassword = () => createSignInUser({ admin: true, password: false });

  beforeAll(async () => {
    previousUrls = crowi.federatedAuthPublicUrls;
    configSnapshot = await snapshotCrowiConfig(crowi);
    await crowi.model('Config').applicationInstall();
    await crowi.getConfigService().load();
    admin = await createSignInUser({ admin: true });
  });

  beforeEach(async () => {
    usePublicWebUrl(PASSKEY_ORIGIN);
    await clearPasswordSignInSettings();
    await crowi.model('UserIdentity').deleteMany({});
    await crowi.model('User').deleteMany({ _id: { $ne: admin.id } });
    await collectionOf('securityevents').deleteMany({});
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    crowi.federatedAuthPublicUrls = previousUrls;
    await restoreCrowiConfig(crowi, configSnapshot);
  });

  it('reports the default scope, what enabling needs and who has no other way in', async () => {
    useUsableProviders('zeta');
    const linked = await createSignInUser();
    await linkIdentity(linked.id, 'zeta');
    const withPasskey = await createSignInUser();
    await crowi
      .model('User')
      .collection.updateOne({ _id: withPasskey.id }, { $set: { 'mfa.passkeys': [{ id: 'k', rpId: PASSKEY_RP_ID, credentialId: 'c' }] } });
    await createSignInUser();

    const res = await get();

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      scope: 'all',
      canEnable: true,
      hasUsableProvider: true,
      passkeyAvailable: true,
      usersWithoutSignInMethod: 1,
      adminsWithoutPassword: 0,
      canSendPasswordReset: false,
    });
  });

  it('writes both keys in one save and audits it once; saving the same again changes nothing', async () => {
    const saveConfig = jest.spyOn(crowi.getConfigService(), 'saveConfig');

    const res = await put('admins-only');

    expect(res.status).toBe(200);
    expect(res.body.scope).toBe('admins-only');
    expect(saveConfig).toHaveBeenCalledTimes(1);
    expect(await stored()).toEqual({ [PASSWORD_SIGN_IN_SCOPE_KEY]: 'admins-only', [REGISTRATION_METHODS_KEY]: 'external-only' });
    expect(await events()).toEqual([expect.objectContaining({ kind: 'password_sign_in.admins_only_enabled', outcome: 'succeeded', actorId: admin.id })]);

    expect((await put('admins-only')).status).toBe(200);
    expect(saveConfig).toHaveBeenCalledTimes(1);
    expect(await events()).toHaveLength(1);
  });

  it('refuses to enable when nothing but a password can sign anyone in, writing nothing', async () => {
    usePublicWebUrl(NO_PASSKEY_ORIGIN);
    expect((await get()).body).toMatchObject({ canEnable: false, hasUsableProvider: false, passkeyAvailable: false });

    const res = await put('admins-only');

    expect([res.status, res.body.error.code]).toEqual([409, 'NO_USABLE_SIGN_IN_METHOD']);
    expect(await stored()).toEqual({});
    expect(await events()).toEqual([]);
  });

  it('refuses to enable while an active administrator has no password, writing nothing', async () => {
    await addAdminWithoutPassword();
    expect((await get()).body).toMatchObject({ canEnable: false, adminsWithoutPassword: 1 });

    const res = await put('admins-only');

    expect([res.status, res.body.error.code]).toEqual([409, 'ADMIN_PASSWORD_REQUIRED']);
    expect(await stored()).toEqual({});
    expect(await events()).toEqual([]);
  });

  it('repairs a half-written state without judging the conditions again', async () => {
    await setPasswordSignInScope('admins-only');
    await crowi.getConfigService().saveConfigValue('crowi', REGISTRATION_METHODS_KEY, 'all');
    await addAdminWithoutPassword();

    const res = await put('admins-only');

    expect(res.status).toBe(200);
    expect(res.body.adminsWithoutPassword).toBe(1);
    expect(await stored()).toMatchObject({ [REGISTRATION_METHODS_KEY]: 'external-only' });
    expect(await events()).toHaveLength(1);
    expect((await put('admins-only')).status).toBe(200);
    expect(await events()).toHaveLength(1);
  });

  it('always lets the scope go back to everyone, leaving the registration methods as they are', async () => {
    await put('admins-only');
    await addAdminWithoutPassword();

    const res = await put('all');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ scope: 'all', canEnable: false });
    expect(await stored()).toEqual({ [PASSWORD_SIGN_IN_SCOPE_KEY]: 'all', [REGISTRATION_METHODS_KEY]: 'external-only' });
    expect((await events()).map((event) => event.kind)).toEqual(
      expect.arrayContaining(['password_sign_in.all_enabled', 'password_sign_in.admins_only_enabled']),
    );
    expect((await put('all')).status).toBe(200);
    expect(await events()).toHaveLength(2);
  });

  it('keeps the save when the audit append fails, and answers 500 when the save fails', async () => {
    // Compiled on first use.
    await events();
    jest.spyOn(mongoose.model('SecurityEvent'), 'create').mockRejectedValueOnce(new Error('audit down'));
    expect((await put('admins-only')).status).toBe(200);
    expect(await stored()).toMatchObject({ [PASSWORD_SIGN_IN_SCOPE_KEY]: 'admins-only' });

    jest.spyOn(crowi.getConfigService(), 'saveConfig').mockRejectedValueOnce(new Error('write failed'));
    expect((await put('all')).status).toBe(500);
    expect(await events()).toEqual([]);
  });

  it('lets an administrator sign in and repair a stored value nothing can read', async () => {
    await crowi.getConfigService().saveConfigValue('crowi', PASSWORD_SIGN_IN_SCOPE_KEY, 'sometimes');
    expect((await get()).status).toBe(500);
    const login = await request(app).post('/api/auth/login').send({ email: admin.email, password: SIGN_IN_PASSWORD });
    expect(login.status).toBe(200);

    const res = await put('all');

    expect(res.status).toBe(200);
    expect(res.body.scope).toBe('all');
  });

  it('is for web-session administrators only', async () => {
    const other = await createSignInUser();
    expect((await request(app).get(PATH).set(authHeaders(other.accessToken))).status).toBe(403);
    expect((await request(app).put(PATH).set(authHeaders(other.accessToken)).send({ scope: 'admins-only' })).status).toBe(403);
    expect(await stored()).toEqual({});
  });
});
