import type { EmailMessage } from '@crowi/plugin-api';
import { Types } from 'mongoose';
import type { UserDocument } from 'src/models/user';
import { ImportEmailSetupRequiredError, ReservedIdentityError } from 'src/models/user';
import { MailService, NoDeliverableRecipientsError } from 'src/service/mail';
import { consumeBackupChallenge, consumeTotpChallenge } from 'src/service/mfa-challenge';
import { issueAdminPasswordResetLink, mintPasswordResetUrl } from 'src/service/password-reset-link';
import { provisionPendingRegistration } from 'src/services/auth-registration';
import { collectionOf, makeUser } from 'src/test/authorization-fixtures';
import { captureDebug } from 'src/test/capture-debug';
import { captureWarnings } from 'src/test/capture-warnings';
import { TestImportRun, uniqueName } from 'src/test/import-fixtures';
import { challengeFixture, enrollTotpForTest } from 'src/test/mfa-fixtures';
import { fakeAuthDriver, useAuthRegistry } from 'src/test/role-sync-fixtures';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createMailTokenUtil } from 'src/util/mail-token';
import { isReservedImportEmail } from 'src/util/reserved-account-email';
import { timeStepOf } from 'src/util/totp';
import { toPageUser } from 'src/util/ts-rest-helpers';
import request from 'supertest';

const User = () => crowi.model('User');
const PASSWORD_HASH = `$2b$10$${'a'.repeat(53)}`;
const rows = () => User().collection;
const activations = (userId: Types.ObjectId) => crowi.model('UserActivation').countDocuments({ userId });
const audits = () => collectionOf('authorizationauditevents');

let adminToken: string;
let sender: { send: jest.Mock };

beforeAll(async () => {
  await crowi.model('Config').applicationInstall();
  await crowi.getConfigService().load();
  const admin = await createTestUser({ name: 'Reserve Admin', username: 'reserve-admin', email: 'reserve-admin@example.com', admin: true });
  adminToken = admin.accessToken;
});

beforeEach(() => {
  sender = { send: jest.fn().mockResolvedValue(undefined) };
  jest.spyOn(crowi.getMailer(), 'isConfigured').mockReturnValue(true);
  jest.spyOn(crowi.getMailer(), 'send').mockImplementation(sender.send);
});

afterEach(() => jest.restoreAllMocks());

async function importPerson(): Promise<UserDocument> {
  const run = new TestImportRun(crowi);
  const step = run.person();
  await run.run(step);
  return (await User().findById(step.userId)) as UserDocument;
}

/** An account that predates the reservation, written past the guard. */
async function legacyReserved(status: number, extra: Record<string, unknown> = {}): Promise<UserDocument> {
  const user = await makeUser(crowi, { status });
  await rows().updateOne({ _id: user._id }, { $set: { email: `${uniqueName('legacy')}@import.invalid`, ...extra } });
  return (await User().findById(user._id)) as UserDocument;
}

/** Links a provider account from a web session: link-start, the provider's callback, then the confirmation. */
async function linkProvider(token: string, subject: string) {
  const previousUrls = crowi.federatedAuthPublicUrls;
  const originalFetch = globalThis.fetch;
  const driver = fakeAuthDriver({
    syncsExternalRoles: false,
    getClientConfig: () => ({ clientId: 'id', clientSecret: 'secret' }),
    fetchProfile: async () => ({ ok: true, profile: { providerUserId: subject, email: `${subject}@example.com` } }),
  });
  useAuthRegistry(crowi, { alpha: driver });
  crowi.federatedAuthPublicUrls = { apiUrl: 'https://api.test.example', webUrl: 'https://web.test.example' };
  globalThis.fetch = jest.fn(async () => new Response(JSON.stringify({ access_token: 'tok' }), { status: 200 }));
  try {
    const start = await request(app).post('/api/auth/providers/alpha/link-start').set(authHeaders(token)).send({});
    expect(start.status).toBe(200);
    const state = new URL(start.body.authorizationUrl).searchParams.get('state') as string;
    const cookie = ([] as string[]).concat(start.headers['set-cookie']).find((c) => c.startsWith('crowi.oauthLinkState.')) as string;
    const callback = await request(app).get(`/api/auth/providers/alpha/callback?code=abc&state=${state}`).set('Cookie', cookie.split(';')[0]).redirects(0);
    const completion = new URL(callback.headers.location as string).searchParams.get('link_completion') as string;
    return await request(app).post(`/api/auth/providers/alpha/link-completions/${completion}`).set(authHeaders(token));
  } finally {
    crowi.federatedAuthPublicUrls = previousUrls;
    globalThis.fetch = originalFetch;
  }
}

const statusActivate = (user: UserDocument) => new Promise<Error | null>((resolve) => user.statusActivate((err) => resolve(err)));

describe('the reserved import domain', () => {
  it('matches the domain and its subdomains however they are written, and nothing else', () => {
    for (const address of ['a@import.invalid', ' A@Import.Invalid. ', 'a@mail.import.invalid', 'x@y@import.invalid'])
      expect(isReservedImportEmail(address)).toBe(true);
    for (const address of ['a@notimport.invalid', 'import.invalid', 'a@import.invalid.example.com', '', null])
      expect(isReservedImportEmail(address)).toBe(false);
  });

  it('is refused by every model write before anything changes', async () => {
    const user = (await User().findById((await makeUser(crowi))._id)) as UserDocument;
    const before = await rows().findOne({ _id: user._id });
    await expect(user.updateEmail('someone@import.invalid')).rejects.toBeInstanceOf(ReservedIdentityError);
    user.email = 'someone@import.invalid';
    await expect(user.save()).rejects.toBeInstanceOf(ReservedIdentityError);
    expect(await rows().findOne({ _id: user._id })).toEqual(before);

    const marked = new (User())({ name: 'm', username: uniqueName('marked'), email: `${uniqueName('m')}@example.com` });
    marked.importProvenance = { runId: 'r', sourceRefDigest: 'd' };
    await expect(marked.save()).rejects.toBeInstanceOf(ReservedIdentityError);
    await expect(User().create({ name: 'x', username: uniqueName('plain'), email: 'x@import.invalid', status: 3 })).rejects.toBeInstanceOf(
      ReservedIdentityError,
    );

    expect(User().isEmailValid('x@import.invalid')).toBe(false);
    const created = await new Promise<Error | null>((resolve) =>
      User().createUserByEmailAndPassword('n', uniqueName('reg'), 'y@import.invalid', 'Password!1', 'en', (err: Error | null) => resolve(err)),
    );
    expect(created).toBeInstanceOf(ReservedIdentityError);
    expect(await rows().countDocuments({ email: 'y@import.invalid' })).toBe(0);
  });

  it('keeps an unrelated save of an account that already had such an address', async () => {
    const legacy = await legacyReserved(2);
    legacy.name = 'Renamed';
    await expect(legacy.save()).resolves.toBeDefined();
  });

  it('makes no invitation for it and keeps inviting the others', async () => {
    const good = `${uniqueName('invitee')}@example.com`;
    const res = await request(app)
      .post('/api/admin/users/invite')
      .set(authHeaders(adminToken))
      .send({ emailList: ['nobody@import.invalid', good] });
    expect(res.status).toBe(200);
    expect(res.body.results.map((r: { status: string }) => r.status)).toEqual(['failed', 'created']);
    expect(await rows().countDocuments({ email: 'nobody@import.invalid' })).toBe(0);
    await crowi.drainSideEffects();
    expect(sender.send.mock.calls.map(([options]) => options.to)).toEqual([good]);
  });

  it('refuses a resend, an invite acceptance, an activation and an admin reset of an older account on it', async () => {
    const invited = await legacyReserved(5);
    const resend = await request(app).post(`/api/admin/users/${invited._id}/resend-invite`).set(authHeaders(adminToken));
    expect(resend.status).toBe(409);
    const invite = createMailTokenUtil().signMailToken({ purpose: 'invite', userId: invited._id.toString(), email: invited.email }).token;
    expect((await request(app).get('/api/invite/accept').query({ token: invite })).status).toBe(401);
    expect(await User().acceptInvitedUser({ userId: invited._id, username: uniqueName('acc'), name: 'n', passwordHash: 'h' }, new Date())).toBeNull();
    expect(await activations(invited._id)).toBe(0);

    const registered = await legacyReserved(1);
    expect(await User().activateRegisteredUser({ userId: registered._id.toString(), email: registered.email, activationGeneration: 0 }, new Date())).toBeNull();
    expect(await activations(registered._id)).toBe(0);

    const active = await legacyReserved(2, { authVersion: 4 });
    expect(await issueAdminPasswordResetLink(crowi, active._id)).toBeNull();
    expect(() => mintPasswordResetUrl(crowi, active)).toThrow();
    const reset = await request(app).post(`/api/admin/users/${active._id}/reset-password`).set(authHeaders(adminToken));
    expect(reset.status).toBe(409);
    expect((await rows().findOne({ _id: active._id }))?.authVersion).toBe(4);
    expect(await audits().countDocuments({ 'target.userId': active._id })).toBe(0);
  });

  it('refuses a provider registration that was granted earlier, before any user id is reserved', async () => {
    const PendingAuthRegistration = crowi.model('PendingAuthRegistration');
    const grant = await PendingAuthRegistration.issueRegistrationGrant({
      provider: 'fed',
      providerUserId: uniqueName('sub'),
      providerLabel: 'Fed',
      profile: { email: 'granted@import.invalid', name: 'G' },
      handoffJkt: 'jkt',
    });
    await expect(provisionPendingRegistration(crowi, grant, uniqueName('granted'))).resolves.toEqual({ kind: 'conflict', field: 'email' });
    expect(await rows().countDocuments({ email: 'granted@import.invalid' })).toBe(0);
    expect(await PendingAuthRegistration.findOne({ 'profile.email': 'granted@import.invalid' })).toMatchObject({ userId: null });
  });
});

describe('a signed link or a self-service change naming a reserved address', () => {
  it('refuses the change of address before anything moves', async () => {
    const self = await createTestUser({ name: 'Self', username: uniqueName('self'), email: `${uniqueName('self')}@example.com` });
    const update = await request(app)
      .put('/api/me')
      .set(authHeaders(self.accessToken))
      .send({ userForm: { name: 'Self', email: 'self@import.invalid', lang: 'en' } });
    expect([update.status, update.body.code]).toEqual([400, 'EMAIL_NOT_ALLOWED']);

    const token = createMailTokenUtil().signMailToken({
      purpose: 'email-change',
      userId: self.user._id.toString(),
      email: 'self@import.invalid',
      fromEmail: self.user.email,
      authVersion: 0,
      emailChangeGeneration: 0,
    }).token;
    expect((await request(app).get('/api/auth/confirm-email-change').query({ token })).status).toBe(401);
    expect((await request(app).post('/api/auth/confirm-email-change').send({ token })).status).toBe(401);
    expect((await rows().findOne({ _id: self.user._id }))?.email).toBe(self.user.email);
  });

  it('issues no second-factor challenge and sets no password for an older account that has two-factor on', async () => {
    const legacy = await legacyReserved(2);
    const { backupCodeHashes } = await enrollTotpForTest(crowi, legacy._id);
    const before = await rows().findOne({ _id: legacy._id });
    const token = createMailTokenUtil().signMailToken({ purpose: 'reset', userId: legacy._id.toString(), email: legacy.email, resetGeneration: 0 }).token;
    const res = await request(app).post('/api/auth/reset-password').send({ token, password: 'brand-new-pw' });
    expect(res.status).toBe(401);
    expect(await rows().findOne({ _id: legacy._id })).toEqual(before);

    // The second factor of a reset started before the reservation cannot complete it either.
    const challenge = await challengeFixture(crowi, legacy._id, { stagedPasswordHash: PASSWORD_HASH });
    const consumed = await consumeTotpChallenge(crowi, {
      userId: legacy._id,
      tokenHash: challenge.tokenHash,
      fenceVersion: challenge.fenceVersion,
      matchedStep: timeStepOf(new Date()),
      now: new Date(),
      commit: { passwordHash: PASSWORD_HASH, emailConfirmedAt: new Date() },
    });
    // The reasons show that the challenge and its fences were still good.
    expect(consumed).toEqual({ ok: false, reason: 'replay' });
    const byBackupCode = await consumeBackupChallenge(crowi, {
      userId: legacy._id,
      tokenHash: challenge.tokenHash,
      fenceVersion: challenge.fenceVersion,
      backupCodeHash: backupCodeHashes[0],
      now: new Date(),
      commit: { passwordHash: PASSWORD_HASH, emailConfirmedAt: new Date() },
    });
    expect(byBackupCode).toEqual({ ok: false, reason: 'backup-code-mismatch' });
    expect((await rows().findOne({ _id: legacy._id }))?.password).not.toBe(PASSWORD_HASH);
  });

  it('creates no administrator at installation', async () => {
    const res = await new Promise<Error | null>((resolve) =>
      User().createUserByEmailAndPassword('Root', uniqueName('root'), 'root@import.invalid', 'Password!1', 'en', (err: Error | null) => resolve(err)),
    );
    expect(res).toBeInstanceOf(ReservedIdentityError);
  });
});

describe('mail to a reserved address', () => {
  const send = async (options: Parameters<MailService['send']>[0]) => {
    const delivered: EmailMessage[] = [];
    const service = new MailService({
      rootDir: '/tmp',
      getConfig: () => ({ crowi: { 'mail:from': 'from@example.com' } }),
      getPlugins: () => ({ active: { mail: { send: async (message: EmailMessage) => void delivered.push(message) } } }),
    } as never);
    await service.send(options);
    return delivered;
  };

  it('is never handed to the sender, and a mixed message keeps the others', async () => {
    jest.restoreAllMocks();
    await expect(send({ to: 'a@import.invalid', cc: 'b@import.invalid', text: 't' })).rejects.toBeInstanceOf(NoDeliverableRecipientsError);
    const [message] = await send({ to: ['a@import.invalid', 'b@example.com'], cc: 'c@import.invalid', bcc: 'd@example.com', text: 't' });
    expect(message).toMatchObject({ to: ['b@example.com'], cc: [], bcc: ['d@example.com'] });
  });

  it('answers an admin test mail from such an account with the usual failure', async () => {
    const admin = await createTestUser({ name: 'Old Admin', username: 'old-admin', email: 'old-admin@example.com', admin: true });
    await rows().updateOne({ _id: admin.user._id }, { $set: { email: 'old-admin@import.invalid' } });
    const sendTest = jest.spyOn(crowi.getMailer(), 'sendTest').mockResolvedValue(undefined);
    const { logged, restore } = captureDebug();
    const res = await request(app).post('/api/admin/mail/test').set(authHeaders(admin.accessToken)).send({});
    restore();
    expect(res.status).toBe(502);
    expect(logged.join('\n')).toContain('sendTestMail refused');
    expect(logged.join('\n')).not.toContain('old-admin@import.invalid');
    expect(res.body.error.code).toBe('MAIL_TEST_FAILED');
    expect(sendTest).not.toHaveBeenCalled();
  });
});

describe('an imported person through the admin screens', () => {
  const list = async (username: string) => (await request(app).get('/api/admin/users').query({ q: username }).set(authHeaders(adminToken))).body.users[0];
  const put = (user: UserDocument, path: string, body?: object) =>
    request(app).put(`/api/admin/users/${user._id}${path}`).set(authHeaders(adminToken)).send(body);

  it('is marked, is not activated or mailed on the placeholder, and then goes real email, activation, reset, sign-in and provider link under one id', async () => {
    const run = new TestImportRun(crowi);
    const step = run.person();
    const role = run.role();
    await run.run(step);
    await run.run(role);
    await run.run(run.membership(step.userId, role));
    const person = (await User().findById(step.userId)) as UserDocument;
    await expect(list(person.username)).resolves.toMatchObject({ imported: true, hasPlaceholderEmail: true, home: { state: 'none' } });

    expect((await put(person, '/status/active')).status).toBe(409);
    await expect(statusActivate(person)).resolves.toBeInstanceOf(ImportEmailSetupRequiredError);
    expect(await activations(person._id)).toBe(0);
    const reserved = await put(person, '/email', { email: person.email });
    expect([reserved.status, reserved.body.error.message]).toEqual([409, 'This email address is reserved']);
    expect(await audits().countDocuments({ kind: 'user.email-change' })).toBe(0);
    expect((await rows().findOne({ _id: person._id }))?.authVersion).toBeUndefined();

    const email = `${uniqueName('real')}@example.com`;
    expect((await put(person, '/email', { email })).status).toBe(200);
    await expect(list(person.username)).resolves.toMatchObject({ imported: true, email });
    expect(await list(person.username)).not.toHaveProperty('hasPlaceholderEmail');
    expect((await rows().findOne({ _id: person._id }))?.emailConfirmedAt).toBeNull();

    expect((await put(person, '/status/active')).status).toBe(200);
    const reset = await request(app).post(`/api/admin/users/${person._id}/reset-password`).set(authHeaders(adminToken));
    expect(reset.status).toBe(200);
    const sent = sender.send.mock.calls.at(-1)?.[0] as { to: string; vars: { resetUrl: string } };
    expect(sent.to).toBe(email);
    expect(JSON.stringify(sent)).not.toContain(person.importProvenance?.sourceRefDigest);
    const token = new URL(sent.vars.resetUrl, 'http://localhost').searchParams.get('token');
    const done = await request(app).post('/api/auth/reset-password').send({ token, password: 'brand-new-pw' });
    expect(done.status).toBe(200);
    const login = await request(app).post('/api/auth/login').send({ email, password: 'brand-new-pw' });
    expect([login.status, login.body.user.id]).toEqual([200, person._id.toString()]);

    const linked = await linkProvider(login.body.accessToken, uniqueName('sub'));
    expect([linked.status, linked.body]).toEqual([200, { result: 'linked' }]);
    expect(await crowi.model('UserIdentity').countDocuments({ userId: person._id, provider: 'alpha' })).toBe(1);
    expect((await rows().findOne({ _id: person._id }))?.importProvenance).toEqual({ runId: run.runId, sourceRefDigest: step.sourceRefDigest });
    const membership = { userId: person._id, roleId: new Types.ObjectId(role.roleId) };
    expect(await collectionOf('rolememberships').findOne(membership)).toMatchObject({ present: true });
    expect((await collectionOf('userauthorizationstates').findOne({ userId: person._id }))?.roleIds.map(String)).toContain(role.roleId);
  });

  it('logs only ids and fixed words for later admin operations, whether they succeed or fail', async () => {
    const person = await importPerson();
    const email = `${uniqueName('private')}@example.com`;
    await put(person, '/email', { email });
    const digest = person.importProvenance?.sourceRefDigest as string;
    const secrets = [email, digest, person.name];
    const driverError = () => new Error(`E11000 duplicate key { email: "${email}", name: "${person.name}", ref: "${digest}" }`);
    const warnings = captureWarnings();
    const { logged, restore } = captureDebug();
    const user = async () => (await User().findById(person._id)) as UserDocument;
    const call = (method: 'statusDelete' | 'makeAdmin') => async () => {
      const doc = await user();
      return new Promise<unknown>((resolve) => doc[method](resolve));
    };

    try {
      // Each operation once with the store refusing it, then once for real.
      for (const path of ['/status/active', '/status/suspended']) {
        const failing = jest.spyOn(User(), 'findOneAndUpdate').mockRejectedValueOnce(driverError());
        expect((await put(person, path)).status).toBeGreaterThanOrEqual(400);
        failing.mockRestore();
        expect((await put(person, path)).status).toBe(200);
      }
      await put(person, '/status/active');
      const admin = (method: 'put' | 'delete') => request(app)[method](`/api/admin/users/${person._id}/admin`).set(authHeaders(adminToken));
      for (const method of ['put', 'delete'] as const) {
        const failing = jest.spyOn(User().prototype, 'save').mockRejectedValueOnce(driverError());
        expect((await admin(method)).status).toBeGreaterThanOrEqual(400);
        failing.mockRestore();
        expect((await admin(method)).status).toBe(200);
      }

      // The reset mail goes through the real mail service to a sender that refuses it.
      jest.restoreAllMocks();
      const after = captureWarnings();
      const mailer = crowi.getMailer();
      const transport = jest.fn().mockRejectedValue(new Error('smtp refused'));
      jest.spyOn(mailer, 'isConfigured').mockReturnValue(true);
      jest.spyOn(mailer as unknown as { getFrom: () => string }, 'getFrom').mockReturnValue('from@example.com');
      jest.spyOn(mailer as unknown as { activeSender: () => unknown }, 'activeSender').mockReturnValue({ send: transport });
      const reset = await request(app).post(`/api/admin/users/${person._id}/reset-password`).set(authHeaders(adminToken));
      expect(reset.body.passwordSetup ?? reset.status).not.toBe('mailed');
      expect(transport).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(transport.mock.calls)).not.toContain(digest);
      expect(JSON.stringify(transport.mock.calls)).not.toContain(person.name);
      warnings.push(...after);

      jest.spyOn(User(), 'findOneAndUpdate').mockRejectedValueOnce(driverError());
      await expect(call('statusDelete')()).resolves.toBeInstanceOf(Error);
      jest.spyOn(User().prototype, 'save').mockRejectedValueOnce(driverError());
      await expect(call('makeAdmin')()).resolves.toBeInstanceOf(Error);
      await call('statusDelete')();
      await crowi.drainSideEffects();
    } finally {
      restore();
    }

    const output = JSON.stringify([warnings, logged]);
    // The capture saw the operations, so the absences below mean something.
    expect(output).toContain(person._id.toString());
    expect(warnings.map((warning) => warning.message)).toContain('a mail could not be sent');
    for (const value of secrets) expect(output).not.toContain(value);
  });

  it('keeps the person visible as the author, hides the placeholder and leaves them out of mentions', async () => {
    const person = await importPerson();
    expect(toPageUser(person as never)).toMatchObject({ username: person.username, name: person.name, email: '' });
    const profile = await request(app).get(`/api/user/${person.username}`).set(authHeaders(adminToken));
    expect(profile.status).toBe(200);
    expect(JSON.stringify(profile.body)).not.toContain('import.invalid');
    expect(JSON.stringify(profile.body)).toContain(person.name);
    const members = await request(app).get('/api/users/autocomplete').query({ q: person.username }).set(authHeaders(adminToken));
    expect(members.status).toBe(200);
    expect(JSON.stringify(members.body)).not.toContain(person._id.toString());
  });

  it('shows the system actor of the import in the access audit and the suspended member of its Role', async () => {
    const run = new TestImportRun(crowi);
    const person = run.person();
    const role = run.role();
    await run.run(person);
    await run.run(role);
    await run.run(run.membership(person.userId, role));

    const audit = await request(app).get('/api/admin/access/audit').set(authHeaders(adminToken));
    expect(audit.status).toBe(200);
    const own = [person.auditOperationId, role.operationId, (run.plan[2] as { operationId: string }).operationId];
    const imported = audit.body.items.filter((item: { operationId: string }) => own.includes(item.operationId));
    expect(imported.map((item: { actorId: unknown; kind: string }) => [item.actorId, item.kind]).sort()).toEqual(
      [
        [null, 'membership.add'],
        [null, 'role.create'],
        [null, 'user.import'],
      ].sort(),
    );
    const members = await request(app).get(`/api/admin/roles/${role.roleId}/members`).set(authHeaders(adminToken));
    expect(members.body.items[0]).toMatchObject({ userId: person.userId, user: { name: person.name, status: 3 } });
  });
});
