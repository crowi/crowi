/** Request-side helpers for the suites that drive a two-factor sign-in over HTTP. */
import type { Types } from 'mongoose';
import request from 'supertest';

import { app, crowi } from 'src/test/setup';
import { createJwtUtil } from 'src/util/jwt';

export const HOST = 'wiki.test';
export const ORIGIN = `http://${HOST}`;
/** Origins a two-factor account is refused from. */
export const BAD_ORIGINS: (string | null)[] = ['http://evil.example', 'null', null];

/** `null` sends no `Origin` at all. */
export const withOrigin = <T extends request.Test>(test: T, origin: string | null = ORIGIN): T => {
  test.set('Host', HOST);
  if (origin !== null) test.set('Origin', origin);
  return test;
};

/** The value and the whole header line of a binding cookie a response sets. */
export function preauthCookie(res: request.Response, name = 'crowi.preauth'): { value: string; header: string } {
  const header = ([] as string[]).concat(res.headers['set-cookie'] ?? []).find((line) => line.startsWith(`${name}=`));
  if (!header) throw new Error(`no ${name} cookie: ${res.status} ${JSON.stringify(res.body)}`);
  return { value: header.split(';')[0].slice(name.length + 1), header };
}

export function verifySecondFactor(input: { challengeToken: string; cookie: string; code: string; method?: 'totp' | 'backup_code'; origin?: string }) {
  return withOrigin(request(app).post('/api/auth/two-factor/verify'), input.origin ?? ORIGIN)
    .set('Cookie', `crowi.preauth=${input.cookie}`)
    .send({ challengeToken: input.challengeToken, method: input.method ?? 'totp', code: input.code });
}

export const claimsOf = (accessToken: string) => createJwtUtil(crowi).verifyToken(accessToken, 'access');

export const userRow = async (userId: Types.ObjectId) => (await crowi.model('User').collection.findOne({ _id: userId }))!;
