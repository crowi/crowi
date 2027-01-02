import { Types } from 'mongoose';
import { type ConfigRow, restoreCrowiConfig, snapshotCrowiConfig } from 'src/test/config-snapshot';
import { enrollTotpForTest, totpCodeForTest } from 'src/test/mfa-fixtures';
import { createPasskeyUser, PASSKEY_ORIGIN, PASSKEY_PASSWORD, signInOptions, startRegistration, usePublicWebUrl } from 'src/test/passkey-http';
import { app, crowi } from 'src/test/setup';
import { preauthCookie, verifySecondFactor, withOrigin } from 'src/test/two-factor-http';
import request from 'supertest';

import {
  beginRegistrationIntent,
  consumeAuthenticationChallenge,
  issueAuthenticationChallenge,
  PASSKEY_BUDGET_WINDOW_MS,
  PASSKEY_CHALLENGE_TTL_MS,
  readRegistrationIntent,
  releaseRegistrationIntent,
  spendPasskeyBudget,
  transitionRegistrationIntent,
} from './webauthn-challenge';

const origin = { rpId: 'wiki.example.com', origin: 'https://wiki.example.com' };

describe('webauthn challenge store', () => {
  const issue = (bindingSecret: string, now = new Date()) => issueAuthenticationChallenge(crowi, { challenge: 'c', bindingSecret, now, ...origin });
  const consume = (token: string, bindingSecret: string, now = new Date(), over: Partial<typeof origin> = {}) =>
    consumeAuthenticationChallenge(crowi, { token, bindingSecret, now, ...origin, ...over });

  it('stores only hashes and is consumed once by the same browser, origin and RP, before it expires', async () => {
    const now = new Date();
    const { token, expiresIn } = await issue('binding', now);
    expect(expiresIn).toBe(300);
    const rows = await crowi.model('WebAuthnChallenge').collection.find({ kind: 'authentication' }).toArray();
    expect(JSON.stringify(rows)).not.toContain(token);
    expect(JSON.stringify(rows)).not.toContain('binding"');

    expect(await consume(token, 'other')).toBeNull();
    expect(await consume(token, 'binding', now, { origin: 'https://other.example.com' })).toBeNull();
    expect(await consume(token, 'binding', new Date(now.getTime() + PASSKEY_CHALLENGE_TTL_MS))).toBeNull();
    expect(await consume(token, 'binding', now)).toEqual({ challenge: 'c' });
    expect(await consume(token, 'binding', now)).toBeNull();
  });

  it('keeps two tabs’ challenges apart and lets one win a race', async () => {
    const [first, second] = [await issue('b'), await issue('b')];
    expect(await consume(second.token, 'b')).not.toBeNull();
    const results = await Promise.all([consume(first.token, 'b'), consume(first.token, 'b')]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  const intent = (userId: Types.ObjectId, now = new Date(), bindingHash = 'h') =>
    beginRegistrationIntent(crowi, {
      userId,
      sessionAuthTime: 1,
      sessionAmr: ['pwd'],
      authVersion: 0,
      mfaFenceVersion: 0,
      bindingHash,
      ...origin,
      now,
    });

  it('holds one slot per account, moves phases by compare-and-set and keeps the absolute expiry', async () => {
    const userId = new Types.ObjectId();
    const now = new Date();
    const first = await intent(userId, now);
    if (!first.ok) throw new Error('expected a slot');
    const stored = await readRegistrationIntent(crowi, userId);
    const move = (from: 'proof' | 'proving', to: 'proving' | 'authorized', over = {}) =>
      transitionRegistrationIntent(crowi, { userId, intentId: stored!.intentId, sessionAmr: ['pwd'], sessionAuthTime: 1, from, to, now, ...over });

    expect(await move('proof', 'proving', { sessionAuthTime: 2 })).toBeNull();
    expect(await move('proof', 'proving', { sessionAmr: ['pwd', 'otp'] })).toBeNull();
    expect(await move('proof', 'proving', { authVersion: 1 })).toBeNull();
    const moved = await Promise.all([move('proof', 'proving'), move('proof', 'proving')]);
    expect(moved.filter(Boolean)).toHaveLength(1);
    expect(await intent(userId, now)).toEqual({ ok: false, reason: 'active' });
    const authorized = await move('proving', 'authorized');
    expect(authorized?.expiresAt).toEqual(stored!.expiresAt);

    // Another browser cannot take an authorized slot; the same one replaces it, and the older intent can no longer release it.
    expect(await intent(userId, now, 'another-browser')).toEqual({ ok: false, reason: 'active' });
    const second = await intent(userId, now);
    expect(second.ok).toBe(true);
    expect(await releaseRegistrationIntent(crowi, { userId, intentId: stored!.intentId })).toBe(false);
    expect(await readRegistrationIntent(crowi, userId)).not.toBeNull();

    // An expired verification no longer holds the account.
    await crowi.model('WebAuthnChallenge').collection.updateOne({ _id: `registration:${userId}` as never }, { $set: { phase: 'completing' } });
    expect(await intent(userId, now)).toEqual({ ok: false, reason: 'active' });
    expect((await intent(userId, new Date(now.getTime() + PASSKEY_CHALLENGE_TTL_MS))).ok).toBe(true);
  });

  it('gives a slot still waiting for the proof to whichever browser starts next', async () => {
    const userId = new Types.ObjectId();
    expect((await intent(userId)).ok).toBe(true);
    expect((await intent(userId, new Date(), 'another-browser')).ok).toBe(true);
  });

  it('counts in fixed five-minute windows, exactly to the cap under concurrency', async () => {
    const windowStart = Math.floor(Date.now() / PASSKEY_BUDGET_WINDOW_MS) * PASSKEY_BUDGET_WINDOW_MS;
    const at = (offset: number) => new Date(windowStart + offset);
    const spend = (subject: string, offset = 1000) => spendPasskeyBudget(crowi, { scope: 'register-authorize', subject, now: at(offset) });

    const results = await Promise.all(Array.from({ length: 16 }, () => spend('a')));
    expect(results.filter((r) => r.ok)).toHaveLength(10);
    expect(await spend('a', 2000)).toEqual({ ok: false, retryAfterSeconds: 298 });
    expect((await spend('b')).ok).toBe(true);
    expect((await spend('a', PASSKEY_BUDGET_WINDOW_MS)).ok).toBe(true);
    const row = await crowi.model('WebAuthnChallenge').collection.findOne({ kind: 'budget' });
    expect(row?.expiresAt).toEqual(at(2 * PASSKEY_BUDGET_WINDOW_MS));
  });

  it('lets a normal day through the global and address caps', async () => {
    // 300 people signing in three times each: 900 of each request, inside the global cap and one address's.
    const caps = await import('./webauthn-challenge');
    expect(caps.PASSKEY_BUDGETS['options-global']).toBeGreaterThanOrEqual(900);
    expect(caps.PASSKEY_BUDGETS['verify-global']).toBeGreaterThanOrEqual(900);
    expect(caps.PASSKEY_BUDGETS).toMatchObject({ 'options-browser': 20, 'verify-browser': 30, 'options-ip': 500, 'verify-ip': 500 });
  });
});

describe('the binding cookies over HTTP', () => {
  let configSnapshot: ConfigRow[];
  let previousUrls: typeof crowi.federatedAuthPublicUrls;

  beforeAll(async () => {
    previousUrls = crowi.federatedAuthPublicUrls;
    usePublicWebUrl(PASSKEY_ORIGIN);
    configSnapshot = await snapshotCrowiConfig(crowi);
    await crowi.model('Config').applicationInstall();
    await crowi.getConfigService().load();
  });

  afterAll(async () => {
    crowi.federatedAuthPublicUrls = previousUrls;
    await restoreCrowiConfig(crowi, configSnapshot);
  });

  it('lets the code through in either order when a browser with no cookie asks for options during a password sign-in', async () => {
    const user = await createPasskeyUser('overlap');
    const { secret } = await enrollTotpForTest(crowi, user.id);
    const login = () => withOrigin(request(app).post('/api/auth/login')).send({ email: user.email, password: PASSKEY_PASSWORD });

    for (const optionsFirst of [true, false]) {
      const responses = await Promise.all(optionsFirst ? [signInOptions(), login()] : [login(), signInOptions()]);
      const [options, pending] = optionsFirst ? responses : [responses[1], responses[0]];
      expect([options.status, pending.status]).toEqual([200, 202]);
      // The browser keeps every cookie it was sent; only its own second-factor one reaches the verify.
      expect(([] as string[]).concat(options.headers['set-cookie']).join('\n')).not.toContain('crowi.preauth=');
      await crowi.model('User').collection.updateOne({ _id: user.id }, { $unset: { lastUsedTotpStep: '' } });
      const verified = await verifySecondFactor({
        challengeToken: pending.body.challengeToken,
        cookie: preauthCookie(pending).value,
        code: await totpCodeForTest(secret, new Date()),
      });
      expect(verified.status).toBe(200);
    }
  });

  it('leaves the registration slot bound to the same browser after anonymous options', async () => {
    const user = await createPasskeyUser('slot-binding');
    const started = await startRegistration(user.accessToken);
    const stored = () => crowi.model('WebAuthnChallenge').collection.findOne({ _id: `registration:${user.id}` as never });
    const before = await stored();

    const options = await signInOptions();

    expect(options.status).toBe(200);
    expect(preauthCookie(options, 'crowi.passkey-preauth').header).toMatch(/; Path=\/api\/auth\/passkeys(;|$)/);
    expect(preauthCookie(started).header).toMatch(/; Path=\/api(;|$)/);
    expect((await stored())?.bindingHash).toBe(before?.bindingHash);
  });
});
