/** Request-side helpers for the suites that drive the passkey ceremonies over HTTP. */
import type { PasskeyRegistrationAuthorizeRequest, PasskeyRegistrationResponse } from '@crowi/api-contract';
import type { Types } from 'mongoose';
import request from 'supertest';

import type { UserDocument } from 'src/models/user';
import { sha256hex } from 'src/service/mfa-challenge';
import { PASSKEY_BUDGETS, PASSKEY_BUDGET_WINDOW_MS, type PasskeyBudgetScope } from 'src/service/webauthn-challenge';
import { app, crowi } from 'src/test/setup';
import { authHeaders, createTestUser } from 'src/test/test-helpers';
import { createJwtUtil } from 'src/util/jwt';

import { SoftwarePasskeyAuthenticator } from './passkey-authenticator';

export const PASSKEY_ORIGIN = 'https://wiki.example.com';
export const PASSKEY_RP_ID = 'wiki.example.com';
export const PASSKEY_PASSWORD = 'correct horse 1!';

/** Points the shared instance at an https public URL, as a deployment with passkeys has. */
export function usePublicWebUrl(webUrl: string | null): void {
  crowi.federatedAuthPublicUrls = webUrl ? { apiUrl: webUrl, webUrl } : null;
}

export const authenticator = (options: Partial<SoftwarePasskeyAuthenticator['options']> = {}) =>
  new SoftwarePasskeyAuthenticator({ rpId: PASSKEY_RP_ID, origin: PASSKEY_ORIGIN, ...options });

let sequence = 0;

export interface PasskeyTestUser {
  id: Types.ObjectId;
  email: string;
  accessToken: string;
  refreshToken: string;
  authTime: number;
  amr: string[];
}

/** An active password account whose session signed in just now with that password. */
export async function createPasskeyUser(prefix = 'pk', options: { amr?: string[]; authTime?: number } = {}): Promise<PasskeyTestUser> {
  sequence += 1;
  const name = `${prefix}-${sequence}`;
  const { user } = await createTestUser({ name, username: name, email: `${name}@example.com` });
  user.setPassword(PASSKEY_PASSWORD);
  await user.save();
  return { id: user._id, email: user.email, ...(await sessionFor(user._id, options)) };
}

export async function sessionFor(userId: Types.ObjectId, options: { amr?: string[]; authTime?: number } = {}) {
  const user = (await crowi.model('User').findById(userId)) as UserDocument;
  const amr = options.amr ?? ['pwd'];
  const authTime = options.authTime ?? Math.floor(Date.now() / 1000);
  const tokens = createJwtUtil(crowi).generateTokens(user, { amr, authTime });
  return { accessToken: tokens.accessToken, refreshToken: tokens.refreshToken, amr, authTime };
}

export const cookieOf = (res: request.Response, name: string): string | undefined => {
  const header = ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((line) => line.startsWith(`${name}=`));
  return header?.split(';')[0].slice(name.length + 1);
};

export const webCall = (method: 'get' | 'post' | 'patch' | 'delete', path: string, token: string | null, cookie?: string) => {
  const test = request(app)[method](`/api${path}`);
  if (method === 'get') test.set('Origin', PASSKEY_ORIGIN);
  else test.set('Origin', PASSKEY_ORIGIN).set('Host', 'wiki.example.com');
  if (token) test.set(authHeaders(token));
  if (cookie) test.set('Cookie', `crowi.preauth=${cookie}`);
  return test;
};

export const startRegistration = (token: string, cookie?: string) => webCall('post', '/me/passkeys/registration/start', token, cookie).send({});

export const authorizeRegistration = (token: string, cookie: string, intentToken: string, proof: PasskeyRegistrationAuthorizeRequest['proof']) =>
  webCall('post', '/me/passkeys/registration/authorize', token, cookie).send({ intentToken, proof });

export const finishRegistration = (
  token: string,
  cookie: string,
  body: { intentToken: string; authorization: string; response: PasskeyRegistrationResponse; name?: string },
) => webCall('post', '/me/passkeys/registration/finish', token, cookie).send(body);

/** Start to authorization with the password; returns what `finish` needs. */
export async function authorizeWithPassword(token: string, factor?: { method: 'totp' | 'backup_code'; code: string }) {
  const started = await startRegistration(token);
  if (started.status !== 200) throw new Error(`start failed: ${started.status} ${JSON.stringify(started.body)}`);
  const cookie = cookieOf(started, 'crowi.preauth')!;
  const intentToken = started.body.intentToken as string;
  const res = await authorizeRegistration(token, cookie, intentToken, { kind: 'password', password: PASSKEY_PASSWORD, ...(factor ? { factor } : {}) });
  if (res.status !== 200) throw new Error(`authorize failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { cookie, intentToken, authorization: res.body.authorization as string, options: res.body.options, started };
}

/** The whole registration; returns the authenticator that now holds the key, and the new session. */
export async function registerPasskey(token: string, key: SoftwarePasskeyAuthenticator = authenticator(), name?: string) {
  const ceremony = await authorizeWithPassword(token);
  const res = await finishRegistration(token, ceremony.cookie, {
    intentToken: ceremony.intentToken,
    authorization: ceremony.authorization,
    response: key.register(ceremony.options),
    ...(name ? { name } : {}),
  });
  if (res.status !== 200) throw new Error(`finish failed: ${res.status} ${JSON.stringify(res.body)}`);
  return { key, res, accessToken: res.body.accessToken as string, refreshToken: res.body.refreshToken as string };
}

export const signInOptions = (cookie?: string) => {
  const test = request(app).post('/api/auth/passkeys/options').set('Origin', PASSKEY_ORIGIN).set('Content-Type', 'application/json');
  if (cookie) test.set('Cookie', `crowi.passkey-preauth=${cookie}`);
  return test.send({});
};

export const signInVerify = (cookie: string | undefined, body: unknown, origin = PASSKEY_ORIGIN) => {
  const test = request(app).post('/api/auth/passkeys/verify').set('Origin', origin).set('Content-Type', 'application/json');
  if (cookie) test.set('Cookie', `crowi.passkey-preauth=${cookie}`);
  return test.send(body as object);
};

export async function signInWithPasskey(key: SoftwarePasskeyAuthenticator, overrides: Parameters<SoftwarePasskeyAuthenticator['assert']>[1] = {}) {
  const options = await signInOptions();
  if (options.status !== 200) throw new Error(`options failed: ${options.status} ${JSON.stringify(options.body)}`);
  const cookie = cookieOf(options, 'crowi.passkey-preauth')!;
  return signInVerify(cookie, { challengeToken: options.body.challengeToken, response: key.assert(options.body.options, overrides) });
}

export const passkeyRows = async (userId: Types.ObjectId) => {
  const row = (await crowi.model('User').collection.findOne({ _id: userId }))!;
  return { row, passkeys: (row.mfa?.passkeys ?? []) as Record<string, unknown>[] };
};

/** Fills a budget for the current and the next window, so a test crossing a boundary still finds it spent. */
export async function exhaustBudget(scope: PasskeyBudgetScope, subject: string): Promise<void> {
  const start = Math.floor(Date.now() / PASSKEY_BUDGET_WINDOW_MS) * PASSKEY_BUDGET_WINDOW_MS;
  for (const windowStart of [start, start + PASSKEY_BUDGET_WINDOW_MS]) {
    await crowi
      .model('WebAuthnChallenge')
      .collection.updateOne(
        { _id: `budget:${scope}:${sha256hex(subject)}:${windowStart}` as never },
        { $set: { kind: 'budget', count: PASSKEY_BUDGETS[scope], expiresAt: new Date(windowStart + 3 * PASSKEY_BUDGET_WINDOW_MS) } },
        { upsert: true },
      );
  }
}
