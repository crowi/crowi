import { listSecurityEvents } from 'src/models/security-event';
import type { UserDocument } from 'src/models/user';
import * as adminActionAudit from 'src/service/admin-action-audit';
import * as externalRoleSync from 'src/service/page-access/external-role-sync';
import { collectionOf } from 'src/test/authorization-fixtures';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { enrollTotpForTest, totpCodeForTest } from 'src/test/mfa-fixtures';
import { authenticator, authorizeWithPassword, finishRegistration, PASSKEY_ORIGIN, PASSKEY_PASSWORD, sessionFor, usePublicWebUrl } from 'src/test/passkey-http';
import { app, crowi, Fixture } from 'src/test/setup';
import { preauthCookie, verifySecondFactor, withOrigin } from 'src/test/two-factor-http';
import { authHeaders } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';
import { toPageUser } from 'src/util/ts-rest-helpers';
import { clearPasswordSignInSettings, linkIdentity, setPasswordSignInScope } from 'src/test/password-sign-in';
import { createMailTokenUtil } from 'src/util/mail-token';
import request from 'supertest';

interface CreateTestUserInput {
  name: string;
  username: string;
  email: string;
  admin?: boolean;
}

// Every user this file creates is tracked here so `clearUsers()` can wipe
// exactly this file's users between describe blocks — instead of a broad
// `User.deleteMany({})` that, when the test database is shared across suites
// under parallel jest workers, also deletes other blocks' JWT-backed seed
// users and makes their authenticated requests 401 on re-auth (the cross-block
// 401 flake). In the per-file-isolated DB the tracked set IS the whole table,
// so the pagination / count assertions below stay exact.
const ownedUserIds = new Set<string>();

const track = (user: UserDocument): UserDocument => {
  ownedUserIds.add(user._id.toString());
  return user;
};

// Seed users via Fixture, registering each id as owned by this file.
const seedUsers = async (infos: Array<Record<string, unknown>>): Promise<UserDocument[]> => {
  const users = (await Fixture.generate('User', infos)) as UserDocument[];
  users.forEach(track);
  return users;
};

// NOTE: This file intentionally defines its own createTestUser rather than
// importing from src/test/test-helpers. It uses the seedUsers+ownedUserIds
// tracking mechanism so that clearUsers() can delete exactly this file's
// users between describe blocks without touching other test files' users.
// This is required for the exact pagination / count assertions in this suite.
const createTestUser = async (info: CreateTestUserInput): Promise<{ user: UserDocument; accessToken: string }> => {
  const User = crowi.model('User');
  const [user] = await seedUsers([info]);
  user.status = User.STATUS_ACTIVE;
  user.admin = !!info.admin;
  await user.save();
  const accessToken = createJwtUtil(crowi).generateTokens(user).accessToken;
  return { user, accessToken };
};

const createPlainUser = async (info: CreateTestUserInput): Promise<UserDocument> => {
  const User = crowi.model('User');
  const [user] = await seedUsers([info]);
  user.status = User.STATUS_ACTIVE;
  await user.save();
  return user;
};

const clearUsers = async () => {
  const User = crowi.model('User');
  // Wipe only this file's users (tracked above) so pagination math stays
  // predictable WITHOUT wiping seed users owned by other blocks/suites.
  await User.deleteMany({ _id: { $in: [...ownedUserIds] } });
  ownedUserIds.clear();
};

// No mail sender is configured in tests, so every route that mails needs both: the readiness answer and the send.
const mockMail = ({ configured = true } = {}) => ({
  isConfigured: jest.spyOn(crowi.getMailer(), 'isConfigured').mockReturnValue(configured),
  send: jest.spyOn(crowi.getMailer(), 'send').mockResolvedValue(undefined),
});

type SentMail = { to: string; htmlTemplate: string; vars: { resetUrl: string } };

const mailedResetToken = (send: jest.SpyInstance, call = 0): string => {
  const { vars } = send.mock.calls[call][0] as SentMail;
  return new URL(vars.resetUrl, 'http://localhost').searchParams.get('token') as string;
};

const auditRowsAbout = (userId: unknown) => collectionOf('authorizationauditevents').find({ 'target.userId': userId }).toArray();

const credentialsOf = async (userId: unknown) => {
  const user = await crowi.model('User').findById(userId).select('+password');
  return { password: user?.password ?? null, authVersion: user?.authVersion ?? 0, resetGeneration: user?.passwordResetGeneration ?? 0 };
};

const sessionStatus = async (token: string) => (await request(app).get('/api/me').set(authHeaders(token))).status;

const consumeResetLink = (token: string, password: string) => request(app).post('/api/auth/reset-password').send({ token, password });

const login = (email: string, password: string) => request(app).post('/api/auth/login').send({ email, password });

const resultsByEmail = <T extends { email: string }>(results: T[]): Map<string, T> => new Map(results.map((r) => [r.email, r]));

describe('Routes /api/admin/users (Hono)', () => {
  describe('GET /api/admin/users', () => {
    let adminToken: string;
    let userToken: string;

    beforeAll(async () => {
      await clearUsers();

      const admin = await createTestUser({
        name: 'List Admin',
        username: 'listAdmin',
        email: 'list-admin@example.com',
        admin: true,
      });
      adminToken = admin.accessToken;

      const normal = await createTestUser({
        name: 'List Normal',
        username: 'listNormal',
        email: 'list-normal@example.com',
        admin: false,
      });
      userToken = normal.accessToken;

      // Distinct users for search / pagination scenarios.
      await createPlainUser({ name: 'Alice Smith', username: 'alice', email: 'alice@example.com' });
      await createPlainUser({ name: 'Bob Jones', username: 'bob', email: 'bob@sample.com' });
      await createPlainUser({ name: 'Carol Carter', username: 'carol', email: 'carol@example.com' });
    });

    it('returns 401 without auth', async () => {
      const res = await request(app).get('/api/admin/users');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 403 for a non-admin user', async () => {
      const res = await request(app).get('/api/admin/users').set(authHeaders(userToken));
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ADMIN_REQUIRED');
    });

    it('returns the full user list for an admin', async () => {
      const res = await request(app).get('/api/admin/users').set(authHeaders(adminToken));

      expect(res.status).toBe(200);
      expect(Array.isArray(res.body.users)).toBe(true);
      expect(res.body.users.length).toBe(5);
      expect(res.body.pager).toMatchObject({
        page: 1,
        pagesCount: 1,
        total: 5,
        previous: null,
        next: null,
        previousDots: false,
        nextDots: false,
      });
      expect(res.body.pager.pages).toEqual([1]);
    });

    it('keeps the AdminPager JSON shape stable after the mongoose-paginate-v2 migration', async () => {
      // mongoose-paginate-v2 renames the result envelope (total→totalDocs,
      // pages→totalPages). The handler absorbs that rename into createPager, so
      // the client-facing pager must still expose the legacy AdminPager keys
      // and must NOT leak the raw paginate-v2 field names.
      const res = await request(app).get('/api/admin/users').set(authHeaders(adminToken));

      expect(res.status).toBe(200);
      expect(Object.keys(res.body.pager).sort()).toEqual(['next', 'nextDots', 'page', 'pages', 'pagesCount', 'previous', 'previousDots', 'total'].sort());
      expect(res.body.pager).not.toHaveProperty('totalDocs');
      expect(res.body.pager).not.toHaveProperty('totalPages');
      expect(res.body.pager).not.toHaveProperty('docs');
      expect(res.body.pager).not.toHaveProperty('hasNextPage');
    });

    it('omits sensitive fields (password / apiToken / googleId / githubId)', async () => {
      const res = await request(app).get('/api/admin/users').set(authHeaders(adminToken));

      expect(res.status).toBe(200);
      for (const u of res.body.users) {
        expect(u).not.toHaveProperty('password');
        expect(u).not.toHaveProperty('apiToken');
        expect(u).not.toHaveProperty('googleId');
        expect(u).not.toHaveProperty('githubId');
      }
    });

    it('filters by free-text query (q) on username/name/email', async () => {
      const res = await request(app).get('/api/admin/users').query({ q: 'alice' }).set(authHeaders(adminToken));

      expect(res.status).toBe(200);
      expect(res.body.users.length).toBe(1);
      expect(res.body.users[0].username).toBe('alice');
      expect(res.body.pager.total).toBe(1);
    });

    it("treats space in q as '|' for regex OR matching (legacy parity)", async () => {
      // 'alice bob' -> regex 'alice|bob' (only first space replaced) — both
      // alice@example.com and bob@sample.com should match.
      const res = await request(app).get('/api/admin/users').query({ q: 'alice bob' }).set(authHeaders(adminToken));

      expect(res.status).toBe(200);
      const usernames = (res.body.users as Array<{ username: string }>).map((u) => u.username).sort();
      expect(usernames).toEqual(['alice', 'bob']);
    });

    it('matches the email field, not just username/name', async () => {
      const res = await request(app).get('/api/admin/users').query({ q: 'sample.com' }).set(authHeaders(adminToken));

      expect(res.status).toBe(200);
      expect(res.body.users.length).toBe(1);
      expect(res.body.users[0].email).toBe('bob@sample.com');
    });

    it('respects the page query parameter', async () => {
      // limit=2 → 5 users → 3 pages → page 2 has indices 2..3
      const res = await request(app).get('/api/admin/users').query({ page: 2, limit: 2 }).set(authHeaders(adminToken));

      expect(res.status).toBe(200);
      expect(res.body.users.length).toBe(2);
      expect(res.body.pager).toMatchObject({
        page: 2,
        pagesCount: 3,
        total: 5,
        previous: 1,
        next: 3,
      });
    });

    it('returns an empty list when q matches nothing', async () => {
      const res = await request(app).get('/api/admin/users').query({ q: 'no-such-user-xyz' }).set(authHeaders(adminToken));

      expect(res.status).toBe(200);
      expect(res.body.users).toEqual([]);
      expect(res.body.pager.total).toBe(0);
    });

    it('AC-1: includes linkedProviders per row, reflecting UserIdentity, with exactly one UserIdentity query for the whole page', async () => {
      const UserIdentity = crowi.model('UserIdentity');
      const alice = await crowi.model('User').findOne({ username: 'alice' });
      if (!alice) throw new Error('alice fixture not found');
      await UserIdentity.create({ userId: alice._id, provider: 'google', providerUserId: 'sub-list-ac1' });

      const findSpy = jest.spyOn(UserIdentity, 'find');
      try {
        const res = await request(app).get('/api/admin/users').set(authHeaders(adminToken));

        expect(res.status).toBe(200);
        expect(findSpy).toHaveBeenCalledTimes(1);
        const byUsername = new Map<string, string[]>(
          (res.body.users as Array<{ username: string; linkedProviders: string[] }>).map((u) => [u.username, u.linkedProviders]),
        );
        expect(byUsername.get('alice')).toEqual(['google']);
        expect(byUsername.get('bob')).toEqual([]);
        expect(byUsername.get('carol')).toEqual([]);
      } finally {
        findSpy.mockRestore();
      }
    });
  });

  describe('GET /api/admin/users/search', () => {
    let adminToken: string;
    let userToken: string;

    beforeAll(async () => {
      await clearUsers();

      const admin = await createTestUser({
        name: 'Search Admin',
        username: 'searchAdmin',
        email: 'search-admin@example.com',
        admin: true,
      });
      adminToken = admin.accessToken;

      const normal = await createTestUser({
        name: 'Search Normal',
        username: 'searchNormal',
        email: 'search-normal@example.com',
        admin: false,
      });
      userToken = normal.accessToken;

      await createPlainUser({ name: 'Dave', username: 'dave', email: 'dave@example.com' });
      await createPlainUser({ name: 'Eve', username: 'eve', email: 'eve@example.org' });
    });

    it('returns 401 without auth', async () => {
      const res = await request(app).get('/api/admin/users/search').query({ email: 'dave' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('AUTHENTICATION_REQUIRED');
    });

    it('returns 403 for a non-admin user', async () => {
      const res = await request(app).get('/api/admin/users/search').query({ email: 'dave' }).set(authHeaders(userToken));
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('ADMIN_REQUIRED');
    });

    it('returns 400 when email param is missing', async () => {
      const res = await request(app).get('/api/admin/users/search').set(authHeaders(adminToken));
      expect(res.status).toBe(400);
    });

    it('returns email-substring matches for an admin', async () => {
      const res = await request(app).get('/api/admin/users/search').query({ email: 'example.com' }).set(authHeaders(adminToken));

      expect(res.status).toBe(200);
      const emails = (res.body.users as Array<{ email: string }>).map((u) => u.email).sort();
      // search-admin@example.com, search-normal@example.com, dave@example.com
      expect(emails).toEqual(['dave@example.com', 'search-admin@example.com', 'search-normal@example.com']);
    });

    it('omits sensitive fields in the search response', async () => {
      const res = await request(app).get('/api/admin/users/search').query({ email: 'dave' }).set(authHeaders(adminToken));

      expect(res.status).toBe(200);
      for (const u of res.body.users) {
        expect(u).not.toHaveProperty('password');
        expect(u).not.toHaveProperty('apiToken');
        expect(u).not.toHaveProperty('googleId');
        expect(u).not.toHaveProperty('githubId');
      }
    });
  });

  describe('POST /api/admin/users/invite', () => {
    let adminToken: string;
    let userToken: string;
    let mail: ReturnType<typeof mockMail>;

    beforeEach(async () => {
      await clearUsers();

      const admin = await createTestUser({
        name: 'Invite Admin',
        username: 'inviteAdmin',
        email: 'invite-admin@example.com',
        admin: true,
      });
      adminToken = admin.accessToken;

      const normal = await createTestUser({
        name: 'Invite Normal',
        username: 'inviteNormal',
        email: 'invite-normal@example.com',
        admin: false,
      });
      userToken = normal.accessToken;
      mail = mockMail();
    });

    afterEach(async () => {
      await crowi.drainSideEffects();
      jest.restoreAllMocks();
    });

    it('invite always sends the invitation mail', async () => {
      // `sendEmail: false` is what an older web build sends; the field is no longer part of the request.
      const res = await request(app)
        .post('/api/admin/users/invite')
        .set(authHeaders(adminToken))
        .send({ emailList: ['always-mailed@example.com'], sendEmail: false });
      expect(res.status).toBe(200);
      await crowi.drainSideEffects();

      expect(mail.send).toHaveBeenCalledTimes(1);
      expect(mail.send.mock.calls[0][0]).toMatchObject({ to: 'always-mailed@example.com', htmlTemplate: 'invite' });
    });

    it('returns 401 without auth', async () => {
      const res = await request(app)
        .post('/api/admin/users/invite')
        .send({ emailList: ['x@example.com'] });
      expect(res.status).toBe(401);
    });

    it('returns 403 for a non-admin user', async () => {
      const res = await request(app)
        .post('/api/admin/users/invite')
        .set(authHeaders(userToken))
        .send({ emailList: ['x@example.com'] });
      expect(res.status).toBe(403);
    });

    it('returns 400 when emailList is empty', async () => {
      const res = await request(app).post('/api/admin/users/invite').set(authHeaders(adminToken)).send({ emailList: [] });
      expect(res.status).toBe(400);
    });

    it('creates new users and reports per-email status', async () => {
      const res = await request(app)
        .post('/api/admin/users/invite')
        .set(authHeaders(adminToken))
        .send({ emailList: ['newcomer1@example.com', 'newcomer2@example.com'] });

      expect(res.status).toBe(200);
      expect(res.body.results).toHaveLength(2);
      const byEmail = resultsByEmail(res.body.results as Array<{ email: string; status: string; userId?: string }>);
      expect(byEmail.get('newcomer1@example.com')?.status).toBe('created');
      expect(byEmail.get('newcomer2@example.com')?.status).toBe('created');
      expect(byEmail.get('newcomer1@example.com')?.userId).toMatch(/^[0-9a-f]{24}$/);

      // `toEqual` on every key (not just a subset) catches a `password`
      // field — or any other extra field — leaking into the wire response,
      // which a looser subset assertion would miss.
      for (const result of res.body.results as Array<Record<string, unknown>>) {
        expect(Object.keys(result).sort()).toEqual(['email', 'status', 'userId']);
        expect(result).not.toHaveProperty('password');
      }
    });

    it('reports already-existing emails as status="exists"', async () => {
      // Pre-create one user; the invite should report it as 'exists' rather than failing.
      await createPlainUser({ name: 'Existing', username: 'existing', email: 'duplicate@example.com' });

      const res = await request(app)
        .post('/api/admin/users/invite')
        .set(authHeaders(adminToken))
        .send({ emailList: ['duplicate@example.com', 'fresh@example.com'] });

      expect(res.status).toBe(200);
      const byEmail = resultsByEmail(res.body.results as Array<{ email: string; status: string }>);
      expect(byEmail.get('duplicate@example.com')?.status).toBe('exists');
      expect(byEmail.get('fresh@example.com')?.status).toBe('created');

      // 'exists' rows carry no userId/password — only { email, status }.
      const existsResult = res.body.results.find((r: { email: string }) => r.email === 'duplicate@example.com');
      expect(Object.keys(existsResult).sort()).toEqual(['email', 'status']);
    });

    it('AC-5: reports a save failure as status="failed" without aborting the batch', async () => {
      const User = crowi.model('User');
      // Both emails are processed concurrently, so the failure is keyed off
      // `this.email` rather than call order (call order between the two
      // concurrent saves is not guaranteed).
      const originalSave = User.prototype.save;
      const saveSpy = jest.spyOn(User.prototype, 'save').mockImplementation(function (this: UserDocument, ...args: unknown[]) {
        if (this.email === 'failing@example.com') {
          return Promise.reject(new Error('forced save failure'));
        }
        return originalSave.apply(this, args);
      });

      try {
        const res = await request(app)
          .post('/api/admin/users/invite')
          .set(authHeaders(adminToken))
          .send({ emailList: ['failing@example.com', 'succeeding@example.com'] });

        expect(res.status).toBe(200);
        const byEmail = resultsByEmail(res.body.results as Array<{ email: string; status: string }>);
        expect(byEmail.get('failing@example.com')?.status).toBe('failed');
        expect(byEmail.get('succeeding@example.com')?.status).toBe('created');
      } finally {
        saveSpy.mockRestore();
      }
    });
  });

  describe('per-user mutating endpoints', () => {
    let adminToken: string;
    let userToken: string;
    let target: UserDocument;
    let adminId: string;
    let mail: ReturnType<typeof mockMail>;

    beforeEach(async () => {
      await clearUsers();

      const admin = await createTestUser({
        name: 'Mut Admin',
        username: 'mutAdmin',
        email: 'mut-admin@example.com',
        admin: true,
      });
      adminToken = admin.accessToken;
      adminId = admin.user._id.toString();

      const normal = await createTestUser({
        name: 'Mut Normal',
        username: 'mutNormal',
        email: 'mut-normal@example.com',
        admin: false,
      });
      userToken = normal.accessToken;

      target = await createPlainUser({ name: 'Target', username: 'target', email: 'target@example.com' });
      mail = mockMail();
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    describe('PATCH /api/admin/users/:id (AC-3: name only, email removed from this route)', () => {
      it('returns 401 without auth', async () => {
        const res = await request(app).patch(`/api/admin/users/${target._id}`).send({ name: 'New' });
        expect(res.status).toBe(401);
      });

      it('returns 403 for a non-admin user', async () => {
        const res = await request(app).patch(`/api/admin/users/${target._id}`).set(authHeaders(userToken)).send({ name: 'New' });
        expect(res.status).toBe(403);
      });

      it('AC-3: updates the name only', async () => {
        const res = await request(app).patch(`/api/admin/users/${target._id}`).set(authHeaders(adminToken)).send({ name: 'Renamed' });

        expect(res.status).toBe(200);
        expect(res.body.user.name).toBe('Renamed');
        expect(res.body.user.email).toBe(target.email);
        expect(res.body.user).not.toHaveProperty('password');
        expect(res.body.user).not.toHaveProperty('apiToken');
      });

      it('AC-3: ignores an email field in the request body — even one that collides with another user', async () => {
        const other = await createPlainUser({ name: 'Other', username: 'other', email: 'other@example.com' });
        const res = await request(app).patch(`/api/admin/users/${target._id}`).set(authHeaders(adminToken)).send({ name: 'Renamed Again', email: other.email });

        expect(res.status).toBe(200);
        expect(res.body.user.name).toBe('Renamed Again');
        // The (unrecognised) email field never reaches User.email.
        expect(res.body.user.email).toBe(target.email);
        const reloaded = await crowi.model('User').findById(target._id);
        expect(reloaded?.email).toBe(target.email);
      });

      it('returns 404 for a non-existent id', async () => {
        // Random valid 24-char hex that does not match any user.
        const res = await request(app).patch('/api/admin/users/0123456789abcdef01234567').set(authHeaders(adminToken)).send({ name: 'X' });
        expect(res.status).toBe(404);
      });

      it('returns 400 for an invalid id', async () => {
        const res = await request(app).patch('/api/admin/users/not-a-valid-id').set(authHeaders(adminToken)).send({ name: 'X' });
        expect(res.status).toBe(400);
      });
    });

    describe('PUT /api/admin/users/:id/admin', () => {
      it('grants admin permission', async () => {
        const res = await request(app).put(`/api/admin/users/${target._id}/admin`).set(authHeaders(adminToken)).send({});
        expect(res.status).toBe(200);
        expect(res.body.user.admin).toBe(true);
      });

      it('returns 404 for a non-existent id', async () => {
        const res = await request(app).put('/api/admin/users/0123456789abcdef01234567/admin').set(authHeaders(adminToken)).send({});
        expect(res.status).toBe(404);
      });

      it('returns 401 without auth', async () => {
        const res = await request(app).put(`/api/admin/users/${target._id}/admin`).send({});
        expect(res.status).toBe(401);
      });
    });

    describe('DELETE /api/admin/users/:id/admin', () => {
      it('revokes admin permission', async () => {
        // Make admin first so the demote actually flips the bit.
        target.admin = true;
        await target.save();

        const res = await request(app).delete(`/api/admin/users/${target._id}/admin`).set(authHeaders(adminToken));
        expect(res.status).toBe(200);
        expect(res.body.user.admin).toBe(false);
      });

      it('returns 403 for a non-admin user', async () => {
        const res = await request(app).delete(`/api/admin/users/${target._id}/admin`).set(authHeaders(userToken));
        expect(res.status).toBe(403);
      });
    });

    describe('PUT /api/admin/users/:id/status/active', () => {
      it('activates a suspended user and emits the userEvent', async () => {
        const User = crowi.model('User');
        target.status = User.STATUS_SUSPENDED;
        await target.save();

        const userEvent = crowi.event('User');
        const onActivated = jest.fn();
        userEvent.on('activated', onActivated);

        const res = await request(app).put(`/api/admin/users/${target._id}/status/active`).set(authHeaders(adminToken)).send({});
        expect(res.status).toBe(200);
        expect(res.body.user.status).toBe(User.STATUS_ACTIVE);
        expect(onActivated).toHaveBeenCalled();

        userEvent.off('activated', onActivated);
      });
    });

    describe('two-factor fences and activation generation', () => {
      const row = async () => (await crowi.model('User').collection.findOne({ _id: target._id }))!;
      const counters = async () => {
        const user = await row();
        return { authVersion: user.authVersion ?? 0, reset: user.passwordResetGeneration ?? 0, fence: user.mfaFenceVersion ?? 0 };
      };
      const approve = () => request(app).put(`/api/admin/users/${target._id}/status/active`).set(authHeaders(adminToken)).send({});

      /** An enrolled target with a password, and the challenge of a sign-in it has started. */
      const startSignIn = async () => {
        target.setPassword('original-password');
        await target.save();
        const { secret } = await enrollTotpForTest(crowi, target._id);
        const res = await withOrigin(request(app).post('/api/auth/login')).send({ email: target.email, password: 'original-password' });
        expect(res.status).toBe(202);
        return { secret, challengeToken: res.body.challengeToken as string, cookie: preauthCookie(res).value };
      };
      const verify = async (pending: Awaited<ReturnType<typeof startSignIn>>) =>
        verifySecondFactor({ ...pending, code: await totpCodeForTest(pending.secret, new Date()) });

      let configSnapshot: ConfigRow[];

      beforeAll(async () => {
        // `/auth/login` answers 503 until the application is installed.
        configSnapshot = await snapshotCrowiConfig(crowi);
        await crowi.model('Config').deleteMany({ ns: 'crowi' });
        await crowi.model('Config').applicationInstall();
        await crowi.getConfigService().load();
      });

      afterAll(async () => {
        await restoreCrowiConfig(crowi, configSnapshot);
      });

      it('approval raises the activation generation once, and approving again changes nothing', async () => {
        await crowi
          .model('User')
          .collection.updateOne({ _id: target._id }, { $set: { status: crowi.model('User').STATUS_REGISTERED, activationGeneration: 0 } });
        const userEvent = crowi.event('User');
        const onActivated = jest.fn();
        userEvent.on('activated', onActivated);
        try {
          expect((await approve()).status).toBe(200);
          const again = await approve();
          expect(again.status).toBe(200);
          expect(again.body.user.status).toBe(crowi.model('User').STATUS_ACTIVE);
          expect((await row()).activationGeneration).toBe(1);
          expect(onActivated).toHaveBeenCalledTimes(1);
        } finally {
          userEvent.off('activated', onActivated);
        }
      });

      it('an administrator reset voids a pending challenge', async () => {
        const pending = await startSignIn();
        const before = await counters();

        expect((await request(app).post(`/api/admin/users/${target._id}/reset-password`).set(authHeaders(adminToken)).send({})).status).toBe(200);

        expect(await counters()).toEqual({ authVersion: before.authVersion + 1, reset: before.reset + 1, fence: before.fence + 1 });
        expect((await verify(pending)).status).toBe(401);
      });

      it('an administrator email change signs the user out and voids a pending challenge; resubmitting the address does neither', async () => {
        const pending = await startSignIn();
        const accessToken = createJwtUtil(crowi).generateTokens(target).accessToken;
        const me = () => request(app).get('/api/auth/me').set(authHeaders(accessToken));
        const change = (email: string) => request(app).put(`/api/admin/users/${target._id}/email`).set(authHeaders(adminToken)).send({ email });
        const before = await counters();

        expect((await change(target.email)).status).toBe(200);
        expect(await counters()).toEqual(before);
        expect((await me()).status).toBe(200);

        expect((await change('fenced-target@example.com')).status).toBe(200);
        expect(await counters()).toEqual({ authVersion: before.authVersion + 1, reset: before.reset + 1, fence: before.fence + 1 });
        expect((await me()).status).toBe(401);
        expect((await verify(pending)).status).toBe(401);
      });
    });

    describe('PUT /api/admin/users/:id/status/suspended', () => {
      it('keeps the passkeys through suspension, which ends sessions that reactivation does not bring back', async () => {
        const User = crowi.model('User');
        await User.collection.updateOne({ _id: target._id }, { $set: { 'mfa.passkeys': [{ id: 'k', credentialId: `c-${target._id}` }] } });
        const session = createJwtUtil(crowi).generateTokens(target).accessToken;
        expect((await request(app).put(`/api/admin/users/${target._id}/status/suspended`).set(authHeaders(adminToken)).send({})).status).toBe(200);
        expect((await request(app).put(`/api/admin/users/${target._id}/status/active`).set(authHeaders(adminToken)).send({})).status).toBe(200);
        const row = (await User.collection.findOne({ _id: target._id }))!;
        expect(row.mfa.passkeys).toHaveLength(1);
        expect(row).toMatchObject({ authVersion: 1, mfaFenceVersion: (target.mfaFenceVersion ?? 0) + 1 });
        expect((await request(app).get('/api/me').set(authHeaders(session))).status).toBe(401);
      });

      it('leaves a registration authorized before the suspension unusable after reactivation', async () => {
        const previousUrls = crowi.federatedAuthPublicUrls;
        usePublicWebUrl(PASSKEY_ORIGIN);
        try {
          target.setPassword(PASSKEY_PASSWORD);
          await target.save();
          const before = await sessionFor(target._id);
          const ceremony = await authorizeWithPassword(before.accessToken);

          await request(app).put(`/api/admin/users/${target._id}/status/suspended`).set(authHeaders(adminToken)).send({});
          await request(app).put(`/api/admin/users/${target._id}/status/active`).set(authHeaders(adminToken)).send({});

          // Same sign-in time and method, so only the session generation differs.
          const after = await sessionFor(target._id, { amr: before.amr, authTime: before.authTime });
          const res = await finishRegistration(after.accessToken, ceremony.cookie, {
            intentToken: ceremony.intentToken,
            authorization: ceremony.authorization,
            response: authenticator().register(ceremony.options),
          });
          expect([res.status, res.body.error?.code]).toEqual([409, 'PASSKEY_INTENT_INVALID']);
          expect((await crowi.model('User').collection.findOne({ _id: target._id }))!.mfa?.passkeys ?? []).toEqual([]);
        } finally {
          usePublicWebUrl(previousUrls?.webUrl ?? null);
        }
      });

      it('suspends an active user', async () => {
        const User = crowi.model('User');
        const res = await request(app).put(`/api/admin/users/${target._id}/status/suspended`).set(authHeaders(adminToken)).send({});
        expect(res.status).toBe(200);
        expect(res.body.user.status).toBe(User.STATUS_SUSPENDED);
      });
    });

    describe('POST /api/admin/users/:id/reset-password', () => {
      const resetPassword = () => request(app).post(`/api/admin/users/${target._id}/reset-password`).set(authHeaders(adminToken)).send({});
      let configSnapshot: ConfigRow[];

      // /auth/login answers 503 until the application is installed.
      beforeAll(async () => {
        configSnapshot = await snapshotCrowiConfig(crowi);
        await crowi.model('Config').applicationInstall();
        await crowi.getConfigService().load();
      });

      afterAll(async () => {
        await restoreCrowiConfig(crowi, configSnapshot);
      });

      it('reset-password returns no password, mails a link and appends a user.password-reset row', async () => {
        await target.setPassword('OriginalPassw0rd!');
        await target.save();
        expect((await login(target.email, 'OriginalPassw0rd!')).status).toBe(200);

        const res = await resetPassword();

        expect(res.status).toBe(200);
        expect(Object.keys(res.body)).toEqual(['user']);
        expect(res.body.user._id).toBe(target._id.toString());
        expect(res.body.user).not.toHaveProperty('password');
        expect(JSON.stringify(res.body)).not.toContain('token');

        const rows = await auditRowsAbout(target._id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ kind: 'user.password-reset', outcome: 'succeeded', detail: null });
        expect(String(rows[0].actorId)).toBe(adminId);

        expect(mail.send).toHaveBeenCalledTimes(1);
        expect(mail.send.mock.calls[0][0]).toMatchObject({ to: target.email, htmlTemplate: 'adminPasswordReset' });
        expect((mail.send.mock.calls[0][0] as SentMail).vars.resetUrl).toMatch(/\/reset-password\?token=/);

        expect((await credentialsOf(target._id)).password).toBeNull();
        expect((await login(target.email, 'OriginalPassw0rd!')).status).toBe(401);
      });

      it('removes every passkey even when the mail fails, and can be sent again', async () => {
        const User = crowi.model('User');
        await target.setPassword('OriginalPassw0rd!');
        await target.save();
        await User.collection.updateOne(
          { _id: target._id },
          { $set: { 'mfa.passkeys': ['a', 'b'].map((id) => ({ id, credentialId: `${target._id}-${id}`, rpId: `${id}.example.com` })) } },
        );
        const notice = jest.spyOn(crowi.getMailer(), 'sendPasskeyNotice').mockRejectedValue(new Error('smtp down'));
        try {
          mail.send.mockRejectedValueOnce(new Error('smtp down'));
          await resetPassword();
          expect((await User.collection.findOne({ _id: target._id }))!.mfa.passkeys).toBeUndefined();
          expect((await credentialsOf(target._id)).password).toBeNull();
          expect(notice).toHaveBeenCalledTimes(1);
          expect((await resetPassword()).status).toBe(200);
          expect(notice).toHaveBeenCalledTimes(1);
          const recoveries = (await listSecurityEvents(crowi, { userId: target._id, limit: 10 })).filter((event) => event.kind === 'passkey.recovery');
          expect(recoveries.map((event) => [event.metadata.source, String(event.actorId)])).toEqual([['admin', adminId]]);
        } finally {
          notice.mockRestore();
        }
      });

      it('a password login of a user who has no password fails whatever is typed', async () => {
        expect((await credentialsOf(target._id)).password).toBeNull();

        for (const typed of ['any-password', 'undefined']) {
          const res = await login(target.email, typed);
          expect(res.status).toBe(401);
          expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
        }
      });

      it("refuses to reset the operating admin's own password, changing nothing", async () => {
        await crowi.model('User').updateOne({ _id: adminId }, { $set: { password: 'own-password-hash' } });
        const original = await credentialsOf(adminId);

        const res = await request(app).post(`/api/admin/users/${adminId}/reset-password`).set(authHeaders(adminToken)).send({});

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('CANNOT_RESET_SELF');
        expect(await credentialsOf(adminId)).toEqual(original);
        expect(await auditRowsAbout(adminId)).toHaveLength(0);
        expect(mail.send).not.toHaveBeenCalled();
      });

      it('is refused while CLIENT_URL is unset, since the mailed link could not be opened', async () => {
        await target.setPassword('OriginalPassw0rd!');
        await target.save();
        const original = await credentialsOf(target._id);
        const baseUrl = jest.spyOn(crowi, 'getBaseUrl').mockReturnValue(null);

        const res = await resetPassword();
        baseUrl.mockRestore();

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('CLIENT_URL_NOT_CONFIGURED');
        expect(await credentialsOf(target._id)).toEqual(original);
        expect(await auditRowsAbout(target._id)).toHaveLength(0);
        expect(mail.send).not.toHaveBeenCalled();
      });

      it('returns 404 for a non-existent id', async () => {
        const res = await request(app).post('/api/admin/users/0123456789abcdef01234567/reset-password').set(authHeaders(adminToken)).send({});
        expect(res.status).toBe(404);
      });

      it('the mailed link is single-use, signs the user in and evicts old sessions', async () => {
        const victimToken = createJwtUtil(crowi).generateTokens(target).accessToken;
        expect(await sessionStatus(victimToken)).toBe(200);

        expect((await resetPassword()).status).toBe(200);
        expect(await sessionStatus(victimToken)).toBe(401);

        const token = mailedResetToken(mail.send);
        const consumed = await consumeResetLink(token, 'chosen-by-the-owner');
        expect(consumed.status).toBe(200);
        expect(await sessionStatus(consumed.body.accessToken)).toBe(200);
        expect((await crowi.model('User').findById(target._id).select('+password'))?.isPasswordValid('chosen-by-the-owner')).toBe(true);

        expect((await consumeResetLink(token, 'second-attempt-pw')).status).toBe(401);
      });

      it('a second reset invalidates the first link, as does one issued before any reset', async () => {
        const before = await crowi.model('User').findById(target._id);
        const selfService = createMailTokenUtil().signMailToken({
          purpose: 'reset',
          userId: target._id.toString(),
          email: before.email,
          resetGeneration: before.passwordResetGeneration ?? 0,
        }).token;

        expect((await resetPassword()).status).toBe(200);
        expect((await resetPassword()).status).toBe(200);

        for (const stale of [selfService, mailedResetToken(mail.send, 0)]) {
          expect((await request(app).get('/api/auth/reset-password').query({ token: stale })).status).toBe(401);
          expect((await consumeResetLink(stale, 'attacker-chosen-pw')).status).toBe(401);
        }
        expect((await consumeResetLink(mailedResetToken(mail.send, 1), 'chosen-by-the-owner')).status).toBe(200);
      });

      it('reset-password refuses inactive users, reports mail failure, and sends nothing when the audit write fails', async () => {
        const User = crowi.model('User');
        await target.setPassword('OriginalPassw0rd!');
        await target.save();
        const session = createJwtUtil(crowi).generateTokens(target).accessToken;
        const original = await credentialsOf(target._id);

        await User.updateOne({ _id: target._id }, { $set: { status: User.STATUS_SUSPENDED } });
        const inactive = await resetPassword();
        expect(inactive.status).toBe(409);
        expect(inactive.body.error.code).toBe('CONFLICT');
        expect(await credentialsOf(target._id)).toEqual(original);
        expect(await auditRowsAbout(target._id)).toHaveLength(0);
        await User.updateOne({ _id: target._id }, { $set: { status: User.STATUS_ACTIVE } });

        const auditSpy = jest.spyOn(adminActionAudit, 'appendAdminActionAudit').mockRejectedValueOnce(new Error('audit down'));
        expect((await resetPassword()).status).toBe(500);
        expect(auditSpy).toHaveBeenCalledTimes(1);
        expect(await credentialsOf(target._id)).toEqual(original);
        expect(await sessionStatus(session)).toBe(200);
        expect((await login(target.email, 'OriginalPassw0rd!')).status).toBe(200);
        expect(mail.send).not.toHaveBeenCalled();

        mail.send.mockRejectedValueOnce(new Error('smtp refused target@example.com'));
        const undelivered = await resetPassword();
        expect(undelivered.status).toBe(502);
        expect(undelivered.body.error.code).toBe('MAIL_DELIVERY_FAILED');
        expect(JSON.stringify(undelivered.body)).not.toContain('smtp refused');
        expect((await credentialsOf(target._id)).password).toBeNull();
        expect(await auditRowsAbout(target._id)).toHaveLength(1);
      });
    });

    describe('PUT /api/admin/users/:id/email', () => {
      it('updates the email', async () => {
        await crowi.model('User').updateOne({ _id: target._id }, { $set: { emailConfirmedAt: new Date() } });
        const res = await request(app).put(`/api/admin/users/${target._id}/email`).set(authHeaders(adminToken)).send({ email: 'updated@example.com' });
        expect(res.status).toBe(200);
        expect(res.body.user.email).toBe('updated@example.com');
        expect((await crowi.model('User').findById(target._id))?.emailConfirmedAt).toBeNull();
      });

      it('returns 409 when the email collides with another user', async () => {
        const other = await createPlainUser({ name: 'Other2', username: 'other2', email: 'other2@example.com' });
        const res = await request(app).put(`/api/admin/users/${target._id}/email`).set(authHeaders(adminToken)).send({ email: other.email });
        expect(res.status).toBe(409);
      });

      it('an admin email change appends a user.email-change row once', async () => {
        const change = () => request(app).put(`/api/admin/users/${target._id}/email`).set(authHeaders(adminToken)).send({ email: 'moved@example.com' });

        expect((await change()).status).toBe(200);
        expect((await change()).status).toBe(200);

        const rows = await auditRowsAbout(target._id);
        expect(rows.map((row) => row.kind)).toEqual(['user.email-change']);
        expect(String(rows[0].actorId)).toBe(adminId);
        expect(JSON.stringify(rows)).not.toContain('@');
      });

      it('leaves the email unchanged when the audit write fails', async () => {
        jest.spyOn(adminActionAudit, 'appendAdminActionAudit').mockRejectedValueOnce(new Error('audit down'));
        const res = await request(app).put(`/api/admin/users/${target._id}/email`).set(authHeaders(adminToken)).send({ email: 'unrecorded@example.com' });

        expect(res.status).toBe(500);
        expect((await crowi.model('User').findById(target._id))?.email).toBe(target.email);
      });

      it('returns 404 for a non-existent id', async () => {
        const res = await request(app)
          .put('/api/admin/users/0123456789abcdef01234567/email')
          .set(authHeaders(adminToken))
          .send({ email: 'whatever@example.com' });
        expect(res.status).toBe(404);
      });

      it('AC-2: refuses a DIFFERENT email for a federated user with 409 EMAIL_LOCKED_BY_FEDERATED_IDENTITY, leaving User.email unchanged', async () => {
        await crowi.model('UserIdentity').create({ userId: target._id, provider: 'google', providerUserId: 'sub-email-lock' });

        const res = await request(app).put(`/api/admin/users/${target._id}/email`).set(authHeaders(adminToken)).send({ email: 'locked-out@example.com' });

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('EMAIL_LOCKED_BY_FEDERATED_IDENTITY');
        const reloaded = await crowi.model('User').findById(target._id);
        expect(reloaded?.email).toBe(target.email);
      });

      it('AC-2: a SAME-email resubmission for a federated user still succeeds (not locked)', async () => {
        await crowi.model('UserIdentity').create({ userId: target._id, provider: 'google', providerUserId: 'sub-email-same' });

        const res = await request(app).put(`/api/admin/users/${target._id}/email`).set(authHeaders(adminToken)).send({ email: target.email });

        expect(res.status).toBe(200);
        expect(res.body.user.email).toBe(target.email);
      });

      it('AC-2: a non-federated user email change still succeeds as before', async () => {
        const res = await request(app).put(`/api/admin/users/${target._id}/email`).set(authHeaders(adminToken)).send({ email: 'never-federated@example.com' });

        expect(res.status).toBe(200);
        expect(res.body.user.email).toBe('never-federated@example.com');
      });

      it("AC-2: a federated user's change to an address that ALSO collides with another user still reports EMAIL_LOCKED_BY_FEDERATED_IDENTITY, not CONFLICT", async () => {
        const other = await createPlainUser({ name: 'Collider', username: 'collider', email: 'collider@example.com' });
        await crowi.model('UserIdentity').create({ userId: target._id, provider: 'google', providerUserId: 'sub-email-lock-and-collide' });

        const res = await request(app).put(`/api/admin/users/${target._id}/email`).set(authHeaders(adminToken)).send({ email: other.email });

        // The federation lock is the reason this is refused, regardless of
        // whether the requested address happens to also be taken — a linked
        // user's change to a different address always has exactly one cause.
        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('EMAIL_LOCKED_BY_FEDERATED_IDENTITY');
        const reloaded = await crowi.model('User').findById(target._id);
        expect(reloaded?.email).toBe(target.email);
      });
    });

    describe('DELETE /api/admin/users/:id/identities/:provider (admin unlink)', () => {
      const unlinkGoogle = () => request(app).delete(`/api/admin/users/${target._id}/identities/google`).set(authHeaders(adminToken));

      it('returns 401 without auth', async () => {
        const res = await request(app).delete(`/api/admin/users/${target._id}/identities/google`);
        expect(res.status).toBe(401);
      });

      it('returns 403 for a non-admin user', async () => {
        const res = await request(app).delete(`/api/admin/users/${target._id}/identities/google`).set(authHeaders(userToken));
        expect(res.status).toBe(403);
      });

      it('returns 400 for an invalid id', async () => {
        const res = await request(app).delete('/api/admin/users/not-a-valid-id/identities/google').set(authHeaders(adminToken));
        expect(res.status).toBe(400);
      });

      it('returns 404 for a non-existent user id', async () => {
        const res = await request(app).delete('/api/admin/users/0123456789abcdef01234567/identities/google').set(authHeaders(adminToken));
        expect(res.status).toBe(404);
      });

      it('returns 404 NOT_LINKED when the target has no identity for that provider', async () => {
        const res = await request(app).delete(`/api/admin/users/${target._id}/identities/google`).set(authHeaders(adminToken));
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('NOT_LINKED');
      });

      it('unlink of a user who has a password changes no credential, mails nothing and records the unlink', async () => {
        const UserIdentity = crowi.model('UserIdentity');
        await target.setPassword('OriginalPassw0rd!');
        await target.save();
        await UserIdentity.create({ userId: target._id, provider: 'google', providerUserId: 'sub-ac4' });
        const session = createJwtUtil(crowi).generateTokens(target).accessToken;
        const original = await credentialsOf(target._id);

        const res = await unlinkGoogle();

        expect(res.status).toBe(200);
        expect(Object.keys(res.body).sort()).toEqual(['passwordSetup', 'user']);
        expect(res.body.passwordSetup).toBeNull();
        expect(await UserIdentity.countDocuments({ userId: target._id, provider: 'google' })).toBe(0);
        expect(await credentialsOf(target._id)).toEqual(original);
        expect(await sessionStatus(session)).toBe(200);
        expect(mail.send).not.toHaveBeenCalled();
        const rows = await auditRowsAbout(target._id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ kind: 'user.identity-unlink', detail: null, target: { provider: 'google' } });
      });

      it('syncs the removed provider with an empty report, as the operating admin', async () => {
        await target.setPassword('OriginalPassw0rd!');
        await target.save();
        await crowi.model('UserIdentity').create({ userId: target._id, provider: 'google', providerUserId: 'sub-role-sync' });
        const syncSpy = jest.spyOn(externalRoleSync, 'syncExternalRoles');
        try {
          expect((await unlinkGoogle()).status).toBe(200);
          expect(syncSpy).toHaveBeenCalledTimes(1);
          const input = syncSpy.mock.calls[0][1];
          expect(input).toMatchObject({ provider: 'google', reported: [], scope: { kind: 'unlink' } });
          expect([String(input.userId), String(input.actorId)]).toEqual([String(target._id), adminId]);
        } finally {
          syncSpy.mockRestore();
        }
      });

      it('unlink mails a reset link instead of a password and appends a user.identity-unlink row', async () => {
        const UserIdentity = crowi.model('UserIdentity');
        const notice = jest.spyOn(crowi.getMailer(), 'sendPasskeyNotice').mockResolvedValue(undefined);
        // `createPlainUser` (Fixture.generate) sets no password — exactly the
        // JIT-federated-only account this path exists for.
        expect((await target.populateSecrets()).isPasswordSet()).toBe(false);
        await UserIdentity.create({ userId: target._id, provider: 'google', providerUserId: 'sub-ac5' });
        await crowi.model('User').collection.updateOne({ _id: target._id }, { $set: { 'mfa.passkeys': [{ id: 'u', credentialId: `u-${target._id}` }] } });
        const session = createJwtUtil(crowi).generateTokens(target).accessToken;

        const res = await unlinkGoogle();

        expect(res.status).toBe(200);
        expect(Object.keys(res.body).sort()).toEqual(['passwordSetup', 'user']);
        expect(res.body.passwordSetup).toBe('mailed');
        expect(await UserIdentity.countDocuments({ userId: target._id, provider: 'google' })).toBe(0);
        expect((await credentialsOf(target._id)).password).toBeNull();
        expect((await crowi.model('User').collection.findOne({ _id: target._id }))!.mfa?.passkeys).toBeUndefined();
        expect(await sessionStatus(session)).toBe(401);
        expect(mail.send).toHaveBeenCalledTimes(1);
        expect(mail.send.mock.calls[0][0]).toMatchObject({ to: target.email, htmlTemplate: 'adminPasswordReset' });
        const rows = await auditRowsAbout(target._id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ kind: 'user.identity-unlink', detail: 'password-reset', target: { provider: 'google' } });
        expect(String(rows[0].actorId)).toBe(adminId);

        expect((await consumeResetLink(mailedResetToken(mail.send), 'chosen-by-the-owner')).status).toBe(200);
        expect(notice).toHaveBeenCalledWith(target.email, expect.anything(), 'removed');
        notice.mockRestore();
      });

      it('reports a failed mail, skips the reset for a suspended user, and removes nothing when the audit write fails', async () => {
        const User = crowi.model('User');
        const UserIdentity = crowi.model('UserIdentity');
        const link = () => UserIdentity.create({ userId: target._id, provider: 'google', providerUserId: 'sub-unlink-failures' });
        const linked = () => UserIdentity.countDocuments({ userId: target._id, provider: 'google' });
        await link();

        jest.spyOn(adminActionAudit, 'appendAdminActionAudit').mockRejectedValueOnce(new Error('audit down'));
        expect((await unlinkGoogle()).status).toBe(500);
        expect(await linked()).toBe(1);
        expect(mail.send).not.toHaveBeenCalled();

        mail.send.mockRejectedValueOnce(new Error('smtp down'));
        const undelivered = await unlinkGoogle();
        expect(undelivered.status).toBe(200);
        expect(undelivered.body.passwordSetup).toBe('mail-failed');
        expect(await linked()).toBe(0);

        await link();
        await User.updateOne({ _id: target._id }, { $set: { status: User.STATUS_SUSPENDED } });
        mail.send.mockClear();
        mail.isConfigured.mockReturnValue(false);
        const suspended = await unlinkGoogle();
        expect(suspended.status).toBe(200);
        expect(suspended.body.passwordSetup).toBeNull();
        expect(mail.send).not.toHaveBeenCalled();
      });

      it('unlink of a passwordless user is refused without mail; existing refusals append no row', async () => {
        const UserIdentity = crowi.model('UserIdentity');
        mail.isConfigured.mockReturnValue(false);

        const notLinked = await unlinkGoogle();
        expect(notLinked.status).toBe(404);

        await UserIdentity.create({ userId: target._id, provider: 'google', providerUserId: 'sub-no-mail' });
        const original = await credentialsOf(target._id);
        const refused = await unlinkGoogle();
        expect(refused.status).toBe(409);
        expect(refused.body.error.code).toBe('MAIL_NOT_CONFIGURED');
        expect(await UserIdentity.countDocuments({ userId: target._id, provider: 'google' })).toBe(1);
        expect(await credentialsOf(target._id)).toEqual(original);
        expect(await auditRowsAbout(target._id)).toHaveLength(0);

        await target.setPassword('OriginalPassw0rd!');
        await target.save();
        expect((await unlinkGoogle()).status).toBe(200);
        expect(await UserIdentity.countDocuments({ userId: target._id, provider: 'google' })).toBe(0);
      });

      it('unlink of a passwordless user is refused while CLIENT_URL is unset; a user with a password is unlinked', async () => {
        const UserIdentity = crowi.model('UserIdentity');
        const linked = () => UserIdentity.countDocuments({ userId: target._id, provider: 'google' });
        await UserIdentity.create({ userId: target._id, provider: 'google', providerUserId: 'sub-no-client-url' });
        const original = await credentialsOf(target._id);
        const baseUrl = jest.spyOn(crowi, 'getBaseUrl').mockReturnValue(null);

        const refused = await unlinkGoogle();
        expect(refused.status).toBe(409);
        expect(refused.body.error.code).toBe('CLIENT_URL_NOT_CONFIGURED');
        expect(await linked()).toBe(1);
        expect(await credentialsOf(target._id)).toEqual(original);
        expect(await auditRowsAbout(target._id)).toHaveLength(0);

        await target.setPassword('OriginalPassw0rd!');
        await target.save();
        const unlinked = await unlinkGoogle();
        baseUrl.mockRestore();
        expect(unlinked.status).toBe(200);
        expect(await linked()).toBe(0);
      });

      it('AC-6: refuses to unlink the operating admin themself with 409 CANNOT_UNLINK_SELF, changing nothing (identity AND password unchanged)', async () => {
        const UserIdentity = crowi.model('UserIdentity');
        const admin = await crowi.model('User').findOne({ email: 'mut-admin@example.com' });
        if (!admin) throw new Error('admin fixture not found');
        await admin.setPassword('AdminOwnPassw0rd!');
        await admin.save();
        await UserIdentity.create({ userId: admin._id, provider: 'google', providerUserId: 'sub-ac6' });

        const res = await request(app).delete(`/api/admin/users/${admin._id}/identities/google`).set(authHeaders(adminToken));

        expect(res.status).toBe(409);
        expect(res.body.error.code).toBe('CANNOT_UNLINK_SELF');
        expect(await UserIdentity.countDocuments({ userId: admin._id, provider: 'google' })).toBe(1);
        const reloaded = await crowi.model('User').findById(admin._id).select('+password');
        expect(reloaded?.isPasswordValid('AdminOwnPassw0rd!')).toBe(true);
        expect(await auditRowsAbout(admin._id)).toHaveLength(0);
      });
    });
  });

  describe('POST /api/admin/users/:id/resend-invite', () => {
    let adminToken: string;
    let userToken: string;
    let invited: UserDocument;
    let sendSpy: jest.SpyInstance;

    beforeEach(async () => {
      await clearUsers();
      const User = crowi.model('User');
      adminToken = (await createTestUser({ name: 'RI Admin', username: 'riadmin', email: 'ri-admin@example.com', admin: true })).accessToken;
      userToken = (await createTestUser({ name: 'RI User', username: 'riuser', email: 'ri-user@example.com' })).accessToken;

      const [u] = await seedUsers([{ name: 'RI Invitee', username: 'riinvitee', email: 'ri-invitee@example.com' }]);
      u.status = User.STATUS_INVITED;
      await u.save();
      invited = u;

      // No mail sender is registered in tests, so getMailer().send() would
      // throw "Mail sender not registered". Spy on it so each test controls
      // whether the (single, memoized) mailer resolves or rejects.
      sendSpy = mockMail().send;
    });

    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('returns 401 without auth', async () => {
      const res = await request(app).post(`/api/admin/users/${invited._id}/resend-invite`);
      expect(res.status).toBe(401);
    });

    it('returns 403 for a non-admin user', async () => {
      const res = await request(app).post(`/api/admin/users/${invited._id}/resend-invite`).set(authHeaders(userToken));
      expect(res.status).toBe(403);
    });

    it('re-issues an invite token and resends the invitation email', async () => {
      const res = await request(app).post(`/api/admin/users/${invited._id}/resend-invite`).set(authHeaders(adminToken));

      expect(res.status).toBe(200);
      expect(res.body.user._id).toBe(invited._id.toString());
      expect(res.body.user).not.toHaveProperty('password');
      // The invite email goes out via the shared mailer.send('invite') path
      // with a fresh token-bearing accept link.
      expect(sendSpy).toHaveBeenCalledTimes(1);
      const arg = sendSpy.mock.calls[0][0] as { to: string; htmlTemplate: string; vars: { inviteUrl: string } };
      expect(arg.htmlTemplate).toBe('invite');
      expect(arg.to).toBe(invited.email);
      expect(arg.vars.inviteUrl).toMatch(/\/invite\/accept\?token=/);
    });

    it('returns 409 when the user is not INVITED (already accepted / never invited)', async () => {
      const active = await createPlainUser({ name: 'RI Active', username: 'riactive', email: 'ri-active@example.com' });
      const res = await request(app).post(`/api/admin/users/${active._id}/resend-invite`).set(authHeaders(adminToken));
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('CONFLICT');
      expect(sendSpy).not.toHaveBeenCalled();
    });

    it('returns 404 for a non-existent id', async () => {
      const res = await request(app).post('/api/admin/users/0123456789abcdef01234567/resend-invite').set(authHeaders(adminToken));
      expect(res.status).toBe(404);
      expect(sendSpy).not.toHaveBeenCalled();
    });

    it('returns 400 for an invalid id', async () => {
      const res = await request(app).post('/api/admin/users/not-a-valid-id/resend-invite').set(authHeaders(adminToken));
      expect(res.status).toBe(400);
    });

    it('returns 500 when the invitation email fails to send', async () => {
      sendSpy.mockRejectedValueOnce(new Error('smtp down'));
      const res = await request(app).post(`/api/admin/users/${invited._id}/resend-invite`).set(authHeaders(adminToken));
      expect(res.status).toBe(500);
    });
  });

  describe('without a configured mail sender', () => {
    afterEach(() => {
      jest.restoreAllMocks();
    });

    it('reset, invite and resend are refused without mail and change nothing', async () => {
      await clearUsers();
      const User = crowi.model('User');
      const { accessToken } = await createTestUser({ name: 'NM Admin', username: 'nmadmin', email: 'nm-admin@example.com', admin: true });
      const active = await createPlainUser({ name: 'NM Active', username: 'nmactive', email: 'nm-active@example.com' });
      const invited = await createPlainUser({ name: 'NM Invited', username: 'nminvited', email: 'nm-invited@example.com' });
      await User.updateOne({ _id: invited._id }, { $set: { status: User.STATUS_INVITED } });
      const mail = mockMail({ configured: false });
      const original = await credentialsOf(active._id);

      const responses = [
        await request(app).post(`/api/admin/users/${active._id}/reset-password`).set(authHeaders(accessToken)).send({}),
        await request(app)
          .post('/api/admin/users/invite')
          .set(authHeaders(accessToken))
          .send({ emailList: ['nm-newcomer@example.com'] }),
        await request(app).post(`/api/admin/users/${invited._id}/resend-invite`).set(authHeaders(accessToken)),
      ];

      expect(responses.map((res) => [res.status, res.body.error?.code])).toEqual(Array(3).fill([409, 'MAIL_NOT_CONFIGURED']));
      expect(await User.countDocuments({ email: 'nm-newcomer@example.com' })).toBe(0);
      expect(await credentialsOf(active._id)).toEqual(original);
      expect(await auditRowsAbout(active._id)).toHaveLength(0);
      expect(mail.send).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/admin/users/pending-count', () => {
    let adminToken: string;

    beforeEach(async () => {
      await clearUsers();
      const User = crowi.model('User');
      adminToken = (await createTestUser({ name: 'PC Admin', username: 'pcadmin', email: 'pc-admin@example.com', admin: true })).accessToken;

      // Two REGISTERED (awaiting approval) + one ACTIVE that must not be counted.
      const [r1, r2] = await seedUsers([
        { name: 'Pending One', username: 'pending1', email: 'pending1@example.com' },
        { name: 'Pending Two', username: 'pending2', email: 'pending2@example.com' },
      ]);
      r1.status = User.STATUS_REGISTERED;
      r2.status = User.STATUS_REGISTERED;
      await r1.save();
      await r2.save();
    });

    it('returns 403 for a non-admin user', async () => {
      const userToken = (await createTestUser({ name: 'PC User', username: 'pcuser', email: 'pc-user@example.com' })).accessToken;
      const res = await request(app).get('/api/admin/users/pending-count').set(authHeaders(userToken));
      expect(res.status).toBe(403);
    });

    it('counts only REGISTERED (awaiting-approval) users', async () => {
      const res = await request(app).get('/api/admin/users/pending-count').set(authHeaders(adminToken));
      expect(res.status).toBe(200);
      expect(res.body.count).toBe(2);
    });
  });

  describe('DELETE /api/admin/users/:id', () => {
    let adminToken: string;
    let invited: UserDocument;

    beforeEach(async () => {
      await clearUsers();
      const User = crowi.model('User');
      adminToken = (await createTestUser({ name: 'Del Admin', username: 'deladmin', email: 'del-admin@example.com', admin: true })).accessToken;
      const [u] = await seedUsers([{ name: 'Invitee', username: 'invitee', email: 'invitee@example.com' }]);
      u.status = User.STATUS_INVITED;
      await u.save();
      invited = u;
    });

    it('physically removes an INVITED user, passkeys included', async () => {
      await crowi.model('User').collection.updateOne({ _id: invited._id }, { $set: { 'mfa.passkeys': [{ id: 'p', credentialId: `p-${invited._id}` }] } });
      const res = await request(app).delete(`/api/admin/users/${invited._id}`).set(authHeaders(adminToken));
      expect(res.status).toBe(200);
      expect(res.body.deletedId).toBe(invited._id.toString());
      expect(await crowi.model('User').collection.findOne({ _id: invited._id })).toBeNull();
    });

    it('returns 409 when the user is not INVITED', async () => {
      const active = await createPlainUser({ name: 'Active U', username: 'activeu', email: 'active-u@example.com' });
      const res = await request(app).delete(`/api/admin/users/${active._id}`).set(authHeaders(adminToken));
      expect(res.status).toBe(409);
    });

    it('returns 404 for a non-existent id', async () => {
      const res = await request(app).delete('/api/admin/users/0123456789abcdef01234567').set(authHeaders(adminToken));
      expect(res.status).toBe(404);
    });
  });
});

describe('user home state (RFC-0026 S-2, AC-17)', () => {
  let adminToken: string;
  let userToken: string;
  let homeAdmin: UserDocument;

  beforeAll(async () => {
    await clearUsers();
    const created = await createTestUser({ name: 'Home Admin', username: 'homeAdmin', email: 'home-admin@example.com', admin: true });
    adminToken = created.accessToken;
    homeAdmin = created.user;
    userToken = (await createTestUser({ name: 'Home Plain', username: 'homePlain', email: 'home-plain@example.com' })).accessToken;
  });

  afterAll(async () => {
    await clearUsers();
  });

  afterEach(async () => {
    const { resetArmsForTest } = await import('src/test/page-write-helpers');
    await resetArmsForTest();
  });

  const retry = (token: string, id: string) => request(app).post(`/api/admin/users/${id}/home/retry`).set(authHeaders(token));

  it('lists each account with its home state and retries a missing home to done', async () => {
    const { user } = await createTestUser({ name: 'Home Missing', username: 'homeMissing', email: 'home-missing@example.com' });
    await crowi.model('UserActivation').ensurePendingMarker(user._id);
    const listed = await request(app).get('/api/admin/users').set(authHeaders(adminToken));
    const row = (listed.body.users as { _id: string; home: unknown }[]).find((item) => item._id === String(user._id));
    expect(row?.home).toEqual({ state: 'pending', code: null });

    const res = await retry(adminToken, String(user._id));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ state: 'done', code: null });
    const Page = crowi.model('Page');
    expect(await Page.findOne({ path: Page.getUserPagePath(user) })).not.toBeNull();
    const after = await request(app).get('/api/admin/users').set(authHeaders(adminToken));
    expect((after.body.users as { _id: string; home: unknown }[]).find((item) => item._id === String(user._id))?.home).toEqual({ state: 'done', code: null });
  });

  it('answers 409 HOME_PATH_OCCUPIED when a Page the user cannot use holds the home path, and renames nothing', async () => {
    const { enableArmsForTest } = await import('src/test/page-write-helpers');
    await enableArmsForTest('page-marker-producers');
    const { user } = await createTestUser({ name: 'Home Occupied', username: 'homeOccupied', email: 'home-occupied@example.com' });
    const [owner] = await seedUsers([{ name: 'Home Squatter', username: 'homeSquatter', email: 'home-squatter@example.com' }]);
    const Page = crowi.model('Page');
    const path = Page.getUserPagePath(user);
    const squatId = new (await import('mongoose')).Types.ObjectId();
    await Page.collection.insertOne({
      _id: squatId,
      path,
      status: 'published',
      redirectTo: null,
      grant: 4,
      grantedUsers: [owner._id],
      creator: owner._id,
      revision: null,
    });

    const res = await retry(adminToken, String(user._id));
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('HOME_PATH_OCCUPIED');
    expect((await Page.collection.findOne({ _id: squatId }))?.path).toBe(path);
    await Page.collection.deleteOne({ _id: squatId });
  });

  it('is refused to a non-admin and answers 404 for an unknown or inactive account', async () => {
    const { user } = await createTestUser({ name: 'Home Guard', username: 'homeGuard', email: 'home-guard@example.com' });
    expect((await retry(userToken, String(user._id))).status).toBe(403);
    expect((await retry(adminToken, '0123456789abcdef01234567')).status).toBe(404);
    const [registered] = await seedUsers([{ name: 'Home Registered', username: 'homeRegistered', email: 'home-registered@example.com' }]);
    await crowi.model('User').updateOne({ _id: registered._id }, { $set: { status: crowi.model('User').STATUS_REGISTERED } });
    expect((await retry(adminToken, String(registered._id))).status).toBe(404);
  });

  it('runs the retry only from an administrator browser session: an admin personal access token or OAuth token is refused and drains nothing', async () => {
    const { user } = await createTestUser({ name: 'Home Session', username: 'homeSession', email: 'home-session@example.com' });
    await crowi.model('UserActivation').ensurePendingMarker(user._id);
    const PersonalAccessToken = crowi.model('PersonalAccessToken');
    const { token: pat, tokenHash } = PersonalAccessToken.generateToken();
    await PersonalAccessToken.create({ tokenHash, userId: homeAdmin._id, name: 'home-retry-pat', scopes: ['read', 'write'] });
    const oauth = createJwtUtil(crowi).signOauthAccessToken({
      apiCredentialVersion: 1,
      user: homeAdmin as never,
      scopes: ['read', 'write'],
      clientId: 'crowi-cli',
    });
    try {
      for (const headers of [{ Authorization: `Bearer ${pat}` }, { Authorization: `Bearer ${oauth}` }]) {
        const res = await request(app).post(`/api/admin/users/${user._id}/home/retry`).set(headers);
        expect({ status: res.status, code: res.body.error?.code }).toEqual({ status: 403, code: 'ADMIN_REQUIRED' });
      }
      expect((await crowi.model('UserActivation').findOne({ userId: user._id }))?.status).toBe('pending');
      const Page = crowi.model('Page');
      expect(await Page.findOne({ path: Page.getUserPagePath(user) })).toBeNull();
    } finally {
      await PersonalAccessToken.deleteMany({ userId: homeAdmin._id });
    }
  });
});

describe('Routes /api/admin/users (Hono) — deleted accounts are not anonymised for admins', () => {
  it('lists a deleted user with its stored identity and status 4, and a re-activation restores the normal display', async () => {
    await clearUsers();
    const admin = await createTestUser({ name: 'Anon Admin', username: 'anonAdmin', email: 'anon-admin@example.com', admin: true });
    const gone = await createPlainUser({ name: 'Gone Person', username: 'gonePerson', email: 'gone-person@example.com' });
    const User = crowi.model('User');
    const stored = { username: `deleted-${gone._id}`, email: `deleted-${gone._id}@deleted.invalid` };
    await User.collection.updateOne({ _id: gone._id }, { $set: { status: User.STATUS_DELETED, ...stored } });

    const res = await request(app).get('/api/admin/users').query({ q: 'Gone Person' }).set(authHeaders(admin.accessToken));

    expect(res.status).toBe(200);
    const row = res.body.users.find((u: { _id: string }) => u._id === String(gone._id));
    expect(row).toMatchObject({ name: 'Gone Person', ...stored, status: 4 });
    expect(row).not.toHaveProperty('deleted');

    // The stored profile is untouched by the read, and a re-activation shows it again on the general surfaces.
    expect(await User.collection.findOne({ _id: gone._id })).toMatchObject({ name: 'Gone Person', ...stored, status: User.STATUS_DELETED });
    await User.collection.updateOne({ _id: gone._id }, { $set: { status: User.STATUS_ACTIVE } });
    expect(toPageUser((await User.findById(gone._id).lean()) as never)).toMatchObject({ name: 'Gone Person', ...stored });
    expect(toPageUser((await User.findById(gone._id).lean()) as never)).not.toHaveProperty('deleted');
    await clearUsers();
  });
});

describe('Routes /api/admin/users (Hono) while password sign-in is for administrators only', () => {
  let adminToken: string;
  const promote = (id: unknown) => request(app).put(`/api/admin/users/${id}/admin`).set(authHeaders(adminToken));
  const adminsWithoutPassword = async () =>
    (await request(app).get('/api/admin/auth/password-sign-in').set(authHeaders(adminToken))).body.adminsWithoutPassword as number;

  beforeAll(async () => {
    const { user, accessToken } = await createTestUser({ name: 'Scope Admin', username: 'scopeAdmin', email: 'scope-admin@example.com', admin: true });
    user.setPassword('OriginalPassw0rd!');
    await user.save();
    adminToken = accessToken;
  });

  beforeEach(async () => {
    await setPasswordSignInScope('admins-only');
  });

  afterAll(async () => {
    await clearPasswordSignInSettings();
  });

  it('promotes only a user who has a password', async () => {
    const without = await createPlainUser({ name: 'No Password', username: 'scopeNoPassword', email: 'scope-no-password@example.com' });
    const refused = await promote(without._id);
    expect([refused.status, refused.body.error.code]).toEqual([409, 'ADMIN_PASSWORD_REQUIRED']);
    expect((await crowi.model('User').findById(without._id))?.admin).toBeFalsy();

    const withPassword = await createPlainUser({ name: 'Has Password', username: 'scopeHasPassword', email: 'scope-has-password@example.com' });
    withPassword.setPassword('OriginalPassw0rd!');
    await withPassword.save();
    expect((await promote(withPassword._id)).status).toBe(200);
  });

  it('lets an administrator reset the password of another, which the setting then reports', async () => {
    const before = await adminsWithoutPassword();
    const other = await createPlainUser({ name: 'Reset Admin', username: 'scopeResetAdmin', email: 'scope-reset-admin@example.com' });
    await crowi.model('User').collection.updateOne({ _id: other._id }, { $set: { admin: true } });
    other.admin = true;
    other.setPassword('OriginalPassw0rd!');
    await other.save();
    mockMail();

    const reset = await request(app).post(`/api/admin/users/${other._id}/reset-password`).set(authHeaders(adminToken)).send({});
    jest.restoreAllMocks();

    expect(reset.status).toBe(200);
    expect(await adminsWithoutPassword()).toBe(before + 1);
    const resave = await request(app).put('/api/admin/auth/password-sign-in').set(authHeaders(adminToken)).send({ scope: 'admins-only' });
    expect([resave.status, resave.body.scope]).toEqual([200, 'admins-only']);
  });

  it('lets a suspended administrator without a password back in, which the setting then reports', async () => {
    const before = await adminsWithoutPassword();
    const User = crowi.model('User');
    const suspended = await createPlainUser({ name: 'Suspended', username: 'scopeSuspended', email: 'scope-suspended@example.com' });
    await User.collection.updateOne({ _id: suspended._id }, { $set: { admin: true, status: User.STATUS_SUSPENDED }, $unset: { password: '' } });

    expect((await request(app).put(`/api/admin/users/${suspended._id}/status/active`).set(authHeaders(adminToken))).status).toBe(200);

    expect(await adminsWithoutPassword()).toBe(before + 1);
    const resave = await request(app).put('/api/admin/auth/password-sign-in').set(authHeaders(adminToken)).send({ scope: 'admins-only' });
    expect(resave.status).toBe(200);
    expect(resave.body.scope).toBe('admins-only');
  });

  it('unlinks an external account of a user with a password without needing mail', async () => {
    const target = await createPlainUser({ name: 'Unlinked', username: 'scopeUnlinked', email: 'scope-unlinked@example.com' });
    target.setPassword('OriginalPassw0rd!');
    await target.save();
    await linkIdentity(target._id, 'google');

    const res = await request(app).delete(`/api/admin/users/${target._id}/identities/google`).set(authHeaders(adminToken));

    expect(res.status).toBe(200);
    expect(res.body.passwordSetup).toBeNull();
  });
});
