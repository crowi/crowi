/**
 * Shared harness for the passkey component tests: a fake `fetch` that routes
 * by method and path (so the real `apiClient`, token handling and refresh run),
 * and the browser features jsdom lacks. `@simplewebauthn/browser` is mocked in
 * each test file, since `vi.mock` is per file.
 */

import { vi } from 'vitest';

export function mkToken(userId: string, type: 'access' | 'refresh' = 'access', iat = 1): string {
  const b64url = (o: unknown) => btoa(JSON.stringify(o)).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url({ userId, type, iat })}.sig`;
}

export const tokenPair = (userId: string, iat = 2) => ({
  accessToken: mkToken(userId, 'access', iat),
  refreshToken: mkToken(userId, 'refresh', iat),
  expiresIn: 3600,
  user: { id: userId, username: 'alice', name: 'Alice', email: 'alice@example.com' },
});

export function signInAs(userId: string): void {
  localStorage.setItem('accessToken', mkToken(userId, 'access'));
  localStorage.setItem('refreshToken', mkToken(userId, 'refresh'));
}

export function stubPasskeySupport(supported = true): void {
  vi.stubGlobal('isSecureContext', supported);
  vi.stubGlobal('PublicKeyCredential', supported ? function PublicKeyCredential() {} : undefined);
  Object.defineProperty(navigator, 'credentials', { configurable: true, value: supported ? { get: () => {}, create: () => {} } : undefined });
}

export const json = (body: unknown, status = 200): Response =>
  new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

export const errorBody = (code: string, details?: Record<string, unknown>) => ({ error: { code, message: 'server text', ...(details ? { details } : {}) } });

export interface SeenRequest {
  method: string;
  path: string;
  headers: Headers;
  body: unknown;
  signal: AbortSignal | undefined;
  credentials: RequestCredentials | undefined;
}

type Handler = (request: SeenRequest) => Response | Promise<Response>;

/** Routes are keyed `"METHOD /api/path"`; an unknown request fails the test loudly. */
export function fakeApi(routes: Record<string, Handler>) {
  const requests: SeenRequest[] = [];
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const path = new URL(String(input), window.location.origin).pathname;
    const method = (init?.method ?? 'GET').toUpperCase();
    const request: SeenRequest = {
      method,
      path,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      signal: init?.signal ?? undefined,
      credentials: init?.credentials,
    };
    requests.push(request);
    const handler = routes[`${method} ${path}`];
    if (!handler) throw new Error(`unexpected request ${method} ${path}`);
    return handler(request);
  });
  vi.stubGlobal('fetch', fetchMock);
  const sent = (method: string, path: string) => requests.filter((r) => r.method === method && r.path === path);
  return { requests, sent, routes };
}

export const capabilityHere = () => ({ available: true, rpId: 'localhost', origin: window.location.origin });

export const passkey = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id,
  name,
  rpId: 'localhost',
  usableHere: true,
  createdAt: '2026-01-02T03:04:00.000Z',
  lastUsedAt: null,
  ...extra,
});

export const statusBody = (passkeys: unknown[], extra: Record<string, unknown> = {}) => ({
  capability: capabilityHere(),
  passkeys,
  hasPassword: true,
  localSignInAllowed: true,
  totpEnabled: false,
  ...extra,
});

export const assertionResponse = {
  id: 'cred',
  rawId: 'cred',
  type: 'public-key',
  response: { authenticatorData: 'a', clientDataJSON: 'c', signature: 's', userHandle: 'u' },
  clientExtensionResults: {},
};

export const registrationResponse = {
  id: 'cred',
  rawId: 'cred',
  type: 'public-key',
  response: { attestationObject: 'a', clientDataJSON: 'c' },
  clientExtensionResults: {},
};
