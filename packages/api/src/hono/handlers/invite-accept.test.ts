process.env.WS_TOKEN_SECRET = process.env.WS_TOKEN_SECRET ?? 'test-ws-token-secret-base64-32bytes-=';

import request from 'supertest';
import { app, crowi, Fixture, INVALID_USERNAME_CASES } from 'src/test/setup';
import type { UserDocument } from 'src/models/user';
import { enrollTotpForTest, totpCodeForTest } from 'src/test/mfa-fixtures';
import { PASSKEY_ORIGIN, usePublicWebUrl } from 'src/test/passkey-http';
import { clearPasswordSignInSettings, linkIdentity, setPasswordSignInScope, useUsableProviders } from 'src/test/password-sign-in';
import { BAD_ORIGINS, claimsOf, ORIGIN, preauthCookie, userRow, verifySecondFactor, withOrigin } from 'src/test/two-factor-http';
import { createMailTokenUtil } from 'src/util/mail-token';

const jsonHeaders = { 'Content-Type': 'application/json' };

/** Create a STATUS_INVITED user (email only) + a valid invite token. */
const createInvitedUser = async (email: string): Promise<{ user: UserDocument; token: string }> => {
  const User = crowi.model('User');
  // Omit `username` (not `''`) to mirror production `createUsersByInvitation`,
  // which leaves it unset so the sparse unique username index excludes invited
  // rows. An empty string is a real value and would collide across tests now
  // that the suite no longer wipes users between cases.
  const [user] = (await Fixture.generate('User', [{ name: '', email }])) as UserDocument[];
  user.status = User.STATUS_INVITED;
  await user.save();
  const { token } = createMailTokenUtil().signMailToken({ purpose: 'invite', userId: user._id.toString(), email });
  return { user, token };
};

describe('Routes /api/invite/accept (Hono)', () => {
  describe('GET /api/invite/accept', () => {
    it('returns the invited email for a valid token', async () => {
      const { token } = await createInvitedUser('preview@example.com');
      const res = await request(app).get('/api/invite/accept').query({ token });
      expect(res.status).toBe(200);
      expect(res.body.email).toBe('preview@example.com');
    });

    it('returns 401 for an invalid token', async () => {
      const res = await request(app).get('/api/invite/accept').query({ token: 'not-a-token' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_INVITE_TOKEN');
    });
  });

  describe('POST /api/invite/accept', () => {
    it('activates the account, signs in, and flips status to ACTIVE', async () => {
      const { user, token } = await createInvitedUser('accept@example.com');
      const User = crowi.model('User');

      const res = await request(app)
        .post('/api/invite/accept')
        .set(jsonHeaders)
        .send({ token, username: 'accepted_user', name: 'Accepted User', password: 'secret123' });

      expect(res.status).toBe(200);
      expect(res.body.accessToken).toBeTruthy();
      expect(res.body.refreshToken).toBeTruthy();
      expect(res.body.user.username).toBe('accepted_user');

      const reloaded = await User.findById(user._id);
      expect(reloaded?.status).toBe(User.STATUS_ACTIVE);
      expect(reloaded?.name).toBe('Accepted User');
      // Clicking the invite link counts as email confirmation.
      expect(reloaded?.emailConfirmedAt).toBeTruthy();
    });

    it('rejects an invalid / expired token with 401', async () => {
      const res = await request(app).post('/api/invite/accept').set(jsonHeaders).send({ token: 'bogus', username: 'x', name: 'X', password: 'secret123' });
      expect(res.status).toBe(401);
    });

    it('rejects a token whose user is already accepted (409)', async () => {
      const { user, token } = await createInvitedUser('already@example.com');
      const User = crowi.model('User');
      user.status = User.STATUS_ACTIVE;
      await user.save();

      const res = await request(app)
        .post('/api/invite/accept')
        .set(jsonHeaders)
        .send({ token, username: 'already_user', name: 'Already', password: 'secret123' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('INVITE_ALREADY_ACCEPTED');
    });

    it('rejects a username already taken by another user (409)', async () => {
      const User = crowi.model('User');
      const [existing] = (await Fixture.generate('User', [{ name: 'Taken', username: 'taken_name', email: 'taken@example.com' }])) as UserDocument[];
      existing.status = User.STATUS_ACTIVE;
      await existing.save();

      const { token } = await createInvitedUser('wantstaken@example.com');
      const res = await request(app).post('/api/invite/accept').set(jsonHeaders).send({ token, username: 'taken_name', name: 'Wants', password: 'secret123' });
      expect(res.status).toBe(409);
      expect(res.body.error.code).toBe('USERNAME_TAKEN');
    });

    // feature-username-validation-contract — the shared `UsernameSchema`
    // rejects a non-conforming username at the OpenAPIHono request boundary
    // (before the handler activates the invited user), and accepts the
    // 1-char / 64-char legal boundary.
    describe('username validation (feature-username-validation-contract)', () => {
      it.each(
        INVALID_USERNAME_CASES,
      )('rejects a username that is %s with 400 VALIDATION_ERROR, leaving the invited user un-activated', async (_label, username) => {
        const User = crowi.model('User');
        const email = `invite-accept-bad-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}@example.com`;
        const { user, token } = await createInvitedUser(email);

        const res = await request(app).post('/api/invite/accept').set(jsonHeaders).send({ token, username, name: 'Bad Username', password: 'secret123' });
        expect(res.status).toBe(400);
        expect(res.body.error?.code).toBe('VALIDATION_ERROR');

        const reloaded = await User.findById(user._id);
        expect(reloaded?.status).toBe(User.STATUS_INVITED);
        expect(reloaded?.username).toBeUndefined();
      });

      it('accepts a 1-character username at the lower boundary', async () => {
        const { token } = await createInvitedUser('invite-accept-min-username@example.com');
        const res = await request(app).post('/api/invite/accept').set(jsonHeaders).send({ token, username: 'q', name: 'Min Username', password: 'secret123' });
        expect(res.status).toBe(200);
        expect(res.body.user.username).toBe('q');
      });

      it('accepts a 64-character username at the upper boundary', async () => {
        const username = 'q'.repeat(64);
        const { token } = await createInvitedUser('invite-accept-max-username@example.com');
        const res = await request(app).post('/api/invite/accept').set(jsonHeaders).send({ token, username, name: 'Max Username', password: 'secret123' });
        expect(res.status).toBe(200);
        expect(res.body.user.username).toBe(username);
      });
    });
  });

  describe('single use and two-factor', () => {
    let serial = 0;
    const accept = (token: string, origin: string | null = ORIGIN) => {
      serial += 1;
      return withOrigin(request(app).post('/api/invite/accept'), origin).send({ token, username: `invitee_${serial}`, name: 'Invitee', password: 'secret123' });
    };

    it('lets exactly one of two concurrent requests win and announces the account once', async () => {
      const { user, token } = await createInvitedUser('invite-race@example.com');
      const userEvent = crowi.event('User');
      let activations = 0;
      const count = () => {
        activations += 1;
      };
      userEvent.on('activated', count);
      try {
        const results = await Promise.all([accept(token), accept(token)]);
        await crowi.drainSideEffects();

        expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
        expect(results.find((res) => res.status === 409)?.body.error.code).toBe('INVITE_ALREADY_ACCEPTED');
        expect(activations).toBe(1);
        expect((await userRow(user._id)).emailConfirmedAt).toBeInstanceOf(Date);
      } finally {
        userEvent.off('activated', count);
      }
    });

    it('accepts from any Origin without two-factor', async () => {
      for (const [index, origin] of BAD_ORIGINS.entries()) {
        const { token } = await createInvitedUser(`invite-any-origin-${index}@example.com`);
        expect((await accept(token, origin)).status).toBe(200);
      }
    });

    it('refuses a disallowed Origin before the transition, then returns a challenge that verifies', async () => {
      const { user, token } = await createInvitedUser('invite-mfa@example.com');
      const { secret } = await enrollTotpForTest(crowi, user._id);
      const before = await userRow(user._id);

      for (const origin of BAD_ORIGINS) {
        const res = await accept(token, origin);
        expect(res.status).toBe(403);
        expect(res.body.error.code).toBe('AUTH_REQUEST_REJECTED');
        expect(res.headers['set-cookie']).toBeUndefined();
      }
      expect(await userRow(user._id)).toEqual(before);

      const res = await accept(token);
      expect(res.status).toBe(202);
      expect(preauthCookie(res).header).toMatch(/; Path=\/api(;|$)/);
      const verified = await verifySecondFactor({
        challengeToken: res.body.challengeToken,
        cookie: preauthCookie(res).value,
        code: await totpCodeForTest(secret, new Date()),
      });
      expect(verified.status).toBe(200);
      expect(claimsOf(verified.body.accessToken)).toMatchObject({ amr: ['invite', 'otp'] });
    });
  });
});

describe('POST /api/invite/accept while password sign-in is for administrators only', () => {
  let previousUrls: typeof crowi.federatedAuthPublicUrls;
  const accept = (token: string, username: string) =>
    request(app).post('/api/invite/accept').set(jsonHeaders).send({ token, username, name: username, password: 'secret123' });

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

  it('gives an account with no other way in a setup session', async () => {
    const { token } = await createInvitedUser('invite-setup@example.com');
    const res = await accept(token, 'invite_setup');
    expect(res.status).toBe(200);
    expect(res.body.signInSetupRequired).toBe(true);
    expect(claimsOf(res.body.accessToken)).toMatchObject({ amr: ['invite', 'password_setup'] });
  });

  it('accepts the invite of an account with another way in without a session', async () => {
    const { user, token } = await createInvitedUser('invite-linked@example.com');
    await linkIdentity(user._id, 'zeta');
    const res = await accept(token, 'invite_linked');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ user: expect.objectContaining({ username: 'invite_linked' }), signInMethodRequired: true });
  });

  it('issues a session as before while the scope is all', async () => {
    await setPasswordSignInScope('all');
    const { user, token } = await createInvitedUser('invite-open@example.com');
    await linkIdentity(user._id, 'zeta');
    const res = await accept(token, 'invite_open');
    expect(res.body.accessToken).toBeTruthy();
    expect(res.body.signInSetupRequired).toBeUndefined();
  });
});
