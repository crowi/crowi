/** Every route the api registers, for the suites that hold each one to a sign-in restriction. */
import type Crowi from 'src/crowi';
import { buildHonoApp } from 'src/hono';

export const DUMMY_ID = '0123456789abcdef01234567';

/** The routes that need no authentication. */
export const PUBLIC_ROUTES = [
  'GET /healthz',
  'GET /readyz',
  'GET /app/info',
  'GET /openapi.json',
  'GET /docs',
  'GET /installer',
  'POST /installer/createAdmin',
  'POST /auth/login',
  'POST /auth/register',
  'POST /auth/refresh',
  'POST /auth/two-factor/verify',
  'POST /auth/handoff',
  'POST /auth/forgot-password',
  'GET /auth/providers',
  'GET /auth/providers/:name/start',
  'GET /auth/providers/:name/callback',
  'GET /auth/federated-registration/:token',
  'POST /auth/federated-registration/:token',
  'POST /auth/federated-registration/:token/logout',
  'GET /invite/accept',
  'POST /invite/accept',
  'GET /auth/reset-password',
  'POST /auth/reset-password',
  'GET /auth/activate',
  'POST /auth/activate',
  'GET /auth/confirm-email-change',
  'POST /auth/confirm-email-change',
  'POST /oauth/token',
  'POST /oauth/revoke',
  'POST /oauth/device/authorize',
  'GET /oauth/device',
  'GET /.well-known/oauth-authorization-server',
  'GET /.well-known/oauth-protected-resource',
  'GET /.well-known/oauth-protected-resource/*',
  'PUT /attachment-uploads/:token',
  'GET /artifact/:pageId/:revisionId',
  'GET /artifact/:pageId/attachments/:attachmentId',
  'GET /files/:id',
  'GET /auth/passkeys/capability',
  'POST /auth/passkeys/options',
  'POST /auth/passkeys/verify',
];

/** `:id{[0-9a-f]{24}}` → `:id`. */
const withoutConstraints = (path: string): string => path.replace(/\{(?:[^{}]|\{[^{}]*\})*\}/g, '');

/** `METHOD /path` for every registered route, `:name` standing for one segment. */
export const registeredRoutes = (crowi: Crowi): string[] => [
  ...new Set(
    buildHonoApp(crowi)
      .routes.filter((route) => route.method !== 'ALL')
      .map((route) => `${route.method} ${withoutConstraints(route.path)}`),
  ),
];

/** A request path for a route shape. */
export const concrete = (path: string): string =>
  path
    .replace(/:(token|key)/g, 'x')
    .replace(/:\w+/g, DUMMY_ID)
    .replace(/\*/g, 'x');
