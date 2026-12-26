process.env.WS_TOKEN_SECRET = process.env.WS_TOKEN_SECRET ?? 'test-ws-token-secret-base64-32bytes-=';

import type { UserDocument } from 'src/models/user';
import { creationFor } from 'src/test/page-write-helpers';
import { app, crowi, Fixture } from 'src/test/setup';
import { enrollTotpForTest } from 'src/test/mfa-fixtures';
import { PASSKEY_ORIGIN, usePublicWebUrl } from 'src/test/passkey-http';
import { clearPasswordSignInSettings, linkIdentity, setPasswordSignInScope, useUsableProviders } from 'src/test/password-sign-in';
import { BAD_ORIGINS, claimsOf, ORIGIN, preauthCookie, userRow, withOrigin } from 'src/test/two-factor-http';
import { createMailTokenUtil } from 'src/util/mail-token';
import request from 'supertest';

const jsonHeaders = { 'Content-Type': 'application/json' };

/** A self-registered, email-unconfirmed (REGISTERED) user + activate token. */
const createUnconfirmedUser = async (email: string): Promise<{ user: UserDocument; token: string }> => {
  const User = crowi.model('User');
  const [user] = (await Fixture.generate('User', [
    { name: 'Pending', username: `pending_${Date.now()}_${Math.floor(Math.random() * 1e6)}`, email },
  ])) as UserDocument[];
  user.status = User.STATUS_REGISTERED;
  user.emailConfirmedAt = null;
  await user.save();
  const { token } = createMailTokenUtil().signMailToken({ purpose: 'activate', userId: user._id.toString(), email, activationGeneration: 0 });
  return { user, token };
};

describe('Routes /api/auth/activate (Hono)', () => {
  describe('GET /api/auth/activate', () => {
    it('validates a good activation token', async () => {
      const { token } = await createUnconfirmedUser('activate-validate@example.com');
      const res = await request(app).get('/api/auth/activate').query({ token });
      expect(res.status).toBe(200);
    });

    it('rejects a bad token with 401', async () => {
      const res = await request(app).get('/api/auth/activate').query({ token: 'nope' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_ACTIVATION_TOKEN');
    });
  });

  describe('POST /api/auth/activate', () => {
    it('confirms email, activates the account, and signs in', async () => {
      const { user, token } = await createUnconfirmedUser('activate@example.com');
      const User = crowi.model('User');

      const res = await request(app).post('/api/auth/activate').set(jsonHeaders).send({ token });
      expect(res.status).toBe(200);
      expect(res.body.accessToken).toBeTruthy();
      expect(res.body.refreshToken).toBeTruthy();

      const reloaded = await User.findById(user._id);
      expect(reloaded?.status).toBe(User.STATUS_ACTIVE);
      expect(reloaded?.emailConfirmedAt).toBeTruthy();
    });

    it('keeps a Page already at the user path as the home: never renamed, no history recorded', async () => {
      const { user, token } = await createUnconfirmedUser('activate-user-page@example.com');
      const Page = crowi.model('Page');
      const PageHistoryEvent = crowi.model('PageHistoryEvent');
      const userPagePath = Page.getUserPagePath(user);
      const manualPage = await Page.createPage(userPagePath, 'manual page', user, { creation: creationFor(user) });

      const res = await request(app).post('/api/auth/activate').set(jsonHeaders).send({ token });
      await crowi.drainSideEffects();

      expect(res.status).toBe(200);
      const canonicalPage = await Page.findOne({ path: userPagePath });
      expect(canonicalPage).toBeTruthy();
      expect(canonicalPage?._id.toString()).toBe(manualPage._id.toString());
      expect(await Page.countDocuments({ path: { $regex: `^${userPagePath}` } })).toBe(1);
      expect(await PageHistoryEvent.countDocuments({ page: manualPage._id, kind: { $ne: 'created' } })).toBe(0);
      expect((await crowi.model('UserActivation').findOne({ userId: user._id }))?.status).toBe('done');
    });

    it('rejects an invalid token with 401', async () => {
      const res = await request(app).post('/api/auth/activate').set(jsonHeaders).send({ token: 'bogus' });
      expect(res.status).toBe(401);
    });

    it('never signs in an already-active account (the link is not a login credential)', async () => {
      const { user, token } = await createUnconfirmedUser('activate-already-active@example.com');
      const User = crowi.model('User');
      // The first click already activated the account; the link stays
      // signature-valid for its full 24h TTL.
      user.status = User.STATUS_ACTIVE;
      user.emailConfirmedAt = new Date();
      await user.save();

      const res = await request(app).post('/api/auth/activate').set(jsonHeaders).send({ token });

      // A 24h-valid mail link must not mint a session for an account that
      // is already active — that would be a first-factor bypass.
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('ACTIVATION_ALREADY_COMPLETED');
      expect(res.body.accessToken).toBeUndefined();
      expect(res.body.refreshToken).toBeUndefined();
    });

    it('rejects a token of the wrong purpose (reset token) with 401', async () => {
      const { user } = await createUnconfirmedUser('wrongpurpose-activate@example.com');
      const resetToken = createMailTokenUtil().signMailToken({
        purpose: 'reset',
        userId: user._id.toString(),
        email: 'wrongpurpose-activate@example.com',
      }).token;
      const res = await request(app).post('/api/auth/activate').set(jsonHeaders).send({ token: resetToken });
      expect(res.status).toBe(401);
    });
  });

  describe('single use', () => {
    const activate = (token: string, origin: string | null = ORIGIN) => withOrigin(request(app).post('/api/auth/activate'), origin).send({ token });

    it('lets exactly one of two concurrent requests win, creating the user page once', async () => {
      const { user, token } = await createUnconfirmedUser('activate-race@example.com');
      const userEvent = crowi.event('User');
      let activations = 0;
      const count = () => {
        activations += 1;
      };
      userEvent.on('activated', count);
      try {
        const results = await Promise.all([activate(token), activate(token)]);
        await crowi.drainSideEffects();

        expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
        expect(results.find((res) => res.status === 409)?.body.error.code).toBe('ACTIVATION_ALREADY_COMPLETED');
        expect(activations).toBe(1);
        const Page = crowi.model('Page');
        expect(await Page.countDocuments({ path: Page.getUserPagePath(user) })).toBe(1);
        expect((await userRow(user._id)).activationGeneration).toBe(1);
      } finally {
        userEvent.off('activated', count);
      }
    });

    it('accepts a link without the generation claim once', async () => {
      const email = 'activate-unclaimed@example.com';
      const { user } = await createUnconfirmedUser(email);
      const { token } = createMailTokenUtil().signMailToken({ purpose: 'activate', userId: user._id.toString(), email });

      expect((await activate(token)).status).toBe(200);
      expect((await activate(token)).status).toBe(409);
    });

    it('refuses a link issued before an administrator approved the account', async () => {
      const { user, token } = await createUnconfirmedUser('activate-approved@example.com');
      await new Promise((resolve) => user.statusActivate(resolve));

      expect((await request(app).get('/api/auth/activate').query({ token })).status).toBe(401);
      const res = await activate(token);
      expect(res.status).toBe(409);
      expect(res.body.accessToken).toBeUndefined();
    });
  });

  describe('Origin', () => {
    const activate = (token: string, origin: string | null) => withOrigin(request(app).post('/api/auth/activate'), origin).send({ token });

    it('does not matter for an account without two-factor', async () => {
      for (const [index, origin] of BAD_ORIGINS.entries()) {
        const { token } = await createUnconfirmedUser(`activate-any-origin-${index}@example.com`);
        expect((await activate(token, origin)).status).toBe(200);
      }
    });

    it('is checked before the transition for a two-factor account, which then gets a challenge', async () => {
      const { user, token } = await createUnconfirmedUser('activate-mfa@example.com');
      await enrollTotpForTest(crowi, user._id);
      const before = await userRow(user._id);

      for (const origin of BAD_ORIGINS) {
        const res = await activate(token, origin);
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('AUTH_REQUEST_REJECTED');
        expect(res.headers['set-cookie']).toBeUndefined();
      }
      expect(await userRow(user._id)).toEqual(before);

      const res = await activate(token, ORIGIN);
      expect(res.status).toBe(202);
      expect(res.body.accessToken).toBeUndefined();
      expect(preauthCookie(res).value).toHaveLength(43);
    });
  });
});

describe('POST /api/auth/activate while password sign-in is for administrators only', () => {
  let previousUrls: typeof crowi.federatedAuthPublicUrls;
  const activate = (token: string) => request(app).post('/api/auth/activate').set(jsonHeaders).send({ token });

  beforeAll(() => {
    previousUrls = crowi.federatedAuthPublicUrls;
  });

  beforeEach(async () => {
    usePublicWebUrl(PASSKEY_ORIGIN);
    useUsableProviders('zeta');
    await setPasswordSignInScope('admins-only');
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await clearPasswordSignInSettings();
  });

  afterAll(() => {
    crowi.federatedAuthPublicUrls = previousUrls;
  });

  it('signs an account with no other way in into a setup session', async () => {
    const { token } = await createUnconfirmedUser('activate-setup@example.com');
    const res = await activate(token);
    expect(res.status).toBe(200);
    expect(res.body.signInSetupRequired).toBe(true);
    expect(claimsOf(res.body.accessToken)).toMatchObject({ amr: ['activation', 'password_setup'] });
  });

  it('activates an account with another way in without a session or a second-factor challenge', async () => {
    const { user, token } = await createUnconfirmedUser('activate-linked@example.com');
    await linkIdentity(user._id, 'zeta');
    await enrollTotpForTest(crowi, user._id);
    const res = await withOrigin(request(app).post('/api/auth/activate')).send({ token });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ user: expect.objectContaining({ email: 'activate-linked@example.com' }), signInMethodRequired: true });
    expect((await crowi.model('User').findById(user._id))?.status).toBe(crowi.model('User').STATUS_ACTIVE);
  });

  it('issues a session as before while the scope is all', async () => {
    await setPasswordSignInScope('all');
    const { user, token } = await createUnconfirmedUser('activate-open@example.com');
    await linkIdentity(user._id, 'zeta');
    const res = await activate(token);
    expect(res.body.accessToken).toBeTruthy();
    expect(res.body.signInSetupRequired).toBeUndefined();
  });
});
