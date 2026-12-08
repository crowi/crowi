/**
 * Shared test helpers for the Hono API integration test suite.
 *
 * Consolidates helpers that were copy-pasted across 20+ test files:
 *   - authHeaders / bearerAuthHeaders
 *   - createTestUser
 *   - createPageViaApi
 *
 * Consumers import from 'src/test/test-helpers'.
 *
 * NOTE: admin/users.test.ts keeps its own createTestUser because it uses the
 * seedUsers+ownedUserIds tracking mechanism required for exact pagination/count
 * assertions. That variant calls this module's authHeaders but manages user
 * creation itself.
 */
import { createServer, type RequestListener, type Server } from 'node:http';
import { Readable } from 'node:stream';
import sharp from 'sharp';
import type { UserDocument } from 'src/models/user';
import { createJwtUtil } from 'src/util/jwt';
import request from 'supertest';

import { app, crowi, Fixture } from './setup';

// ---------------------------------------------------------------------------
// Loopback server for a test-built app
// ---------------------------------------------------------------------------

/**
 * Serve `listener` from a server already listening on 127.0.0.1, for a test that builds its own app instead of using
 * the shared `app`. Close it with {@link closeServer}.
 *
 * Handing supertest a bare listener makes it bind a throwaway server on the wildcard address and then dial
 * 127.0.0.1. Another process can hold that same port on 127.0.0.1 (the kernel lets the two bindings coexist), and the
 * dial then reaches that process, which answers with its own 404 or 401. A server bound on 127.0.0.1 cannot share
 * the port with another loopback listener.
 */
export const listenOnLoopback = async (listener: RequestListener): Promise<Server> => {
  const server = createServer(listener);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  return server;
};

export const closeServer = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });

// ---------------------------------------------------------------------------
// Auth headers
// ---------------------------------------------------------------------------

/**
 * Standard JSON request headers with Bearer token.
 * Use this for the vast majority of JSON API calls.
 */
export const authHeaders = (token: string): Record<string, string> => ({
  Authorization: `Bearer ${token}`,
  'Content-Type': 'application/json',
});

let idempotencyKeySeq = 0;

/**
 * A fresh, well-formed `Idempotency-Key` (16-128 URL-safe characters).
 *
 * RFC-0021 Phase 2c-2a made the header mandatory on the single-page rename, so
 * a test that means to exercise the rename itself has to carry one. Unique per
 * call: reusing a key is a *replay*, which answers from the existing operation
 * record instead of running the command again.
 */
export const idempotencyKey = (): string => `test-idem-key-${String(idempotencyKeySeq++).padStart(8, '0')}`;

/** Auth headers plus a fresh idempotency key, for routes that require one. */
export const idempotentAuthHeaders = (token: string): Record<string, string> => ({
  ...authHeaders(token),
  'Idempotency-Key': idempotencyKey(),
});

/**
 * Bearer-token-only headers — no Content-Type.
 * Use this for multipart / binary uploads where Content-Type must not be set
 * to `application/json` (e.g. attachment upload tests).
 */
export const bearerAuthHeaders = (token: string): Record<string, string> => ({
  Authorization: `Bearer ${token}`,
});

/**
 * `crowi.accessToken` cookie header — the headerless fallback credential
 * (feature-auth-cookie-fallback-scope). Only ever an `access` (web-session)
 * JWT; never a PAT or `oauth_access` token.
 */
export const cookieAuthHeaders = (token: string): Record<string, string> => ({
  Cookie: `crowi.accessToken=${token}`,
});

// ---------------------------------------------------------------------------
// createTestUser
// ---------------------------------------------------------------------------

export interface CreateTestUserInfo {
  name: string;
  username: string;
  email: string;
  admin?: boolean;
  googleId?: string | null;
  githubId?: string | null;
}

/**
 * Generate a Fixture user, set STATUS_ACTIVE, optionally make admin / set
 * OAuth IDs, persist, and mint a JWT access token — returning both the
 * Mongoose document and the token string.
 *
 * For files that need extra tracking (e.g. admin/users.test.ts pagination
 * counts) keep a local wrapper that calls Fixture.generate + ownedUserIds
 * tracking and then issues the JWT via createJwtUtil — do not use this
 * function there.
 */
export const createTestUser = async (info: CreateTestUserInfo): Promise<{ user: UserDocument; accessToken: string }> => {
  const User = crowi.model('User');
  const [user] = (await Fixture.generate('User', [info])) as [UserDocument];
  user.status = User.STATUS_ACTIVE;
  if (info.admin !== undefined) user.admin = !!info.admin;
  if (info.googleId !== undefined) (user as UserDocument & { googleId: string | null }).googleId = info.googleId;
  if (info.githubId !== undefined) (user as UserDocument & { githubId: string | null }).githubId = info.githubId;
  await user.save();
  const accessToken = createJwtUtil(crowi).generateTokens(user).accessToken;
  return { user, accessToken };
};

// ---------------------------------------------------------------------------
// createPageViaApi
// ---------------------------------------------------------------------------

/**
 * Seed a page via the API (POST /api/pages) and return its id + path.
 *
 * All parameters after `body` are optional:
 *   - `grant`: numeric grant value (omit to use the server default)
 *
 * The response body is cast to `{ _id: string; path: string }`. If a caller
 * needs additional fields (e.g. `revision._id` in backlink tests) it should
 * cast the return value locally:
 *
 *   const page = await createPageViaApi(...) as { _id: string; path: string; revision: { _id: string } };
 */
export const createPageViaApi = async (accessToken: string, path: string, body: string, grant?: number): Promise<{ _id: string; path: string }> => {
  const payload: Record<string, unknown> = { path, body };
  if (grant !== undefined) payload.grant = grant;
  const res = await request(app).post('/api/pages').set(authHeaders(accessToken)).send(payload);
  if (res.status !== 200) {
    throw new Error(`Failed to seed page (${path}): ${res.status} ${JSON.stringify(res.body)}`);
  }
  return res.body.page as { _id: string; path: string };
};

// ---------------------------------------------------------------------------
// createWideJpeg
// ---------------------------------------------------------------------------

/**
 * A synthetic 2000x1000 JPEG buffer wide enough (> `TARGET_MAX_WIDTH`, see
 * `util/image-display-derivative.ts`) to force `mode: 'resized'` display
 * derivative generation in attachment upload tests.
 */
export const createWideJpeg = (background: { r: number; g: number; b: number } = { r: 10, g: 20, b: 30 }): Promise<Buffer> =>
  sharp({ create: { width: 2000, height: 1000, channels: 3, background } })
    .jpeg()
    .toBuffer();

// ---------------------------------------------------------------------------
// unsizedStream
// ---------------------------------------------------------------------------

/**
 * A `Readable` of exactly `totalBytes` zero bytes, streamed in 1 MB chunks,
 * that carries no known length up front. Attaching this (instead of a
 * `Buffer`) to a `supertest` multipart request forces the request onto
 * chunked transfer-encoding — no `Content-Length` header — so an upload-size
 * test can exercise a handler's rejection of a request whose size cannot be
 * bounded from its headers before the body would be buffered.
 */
export const unsizedStream = (totalBytes: number): Readable => {
  const CHUNK = 1024 * 1024;
  let remaining = totalBytes;
  return new Readable({
    read() {
      if (remaining <= 0) {
        this.push(null);
        return;
      }
      const size = Math.min(CHUNK, remaining);
      remaining -= size;
      this.push(Buffer.alloc(size, 0));
    },
  });
};
