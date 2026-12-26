/**
 * Auxiliary per-IP cap on second-factor attempts, counted in this process. The
 * authoritative limit is the attempt budget on the User document.
 */
import { getConnInfo } from '@hono/node-server/conninfo';
import type { Context, MiddlewareHandler } from 'hono';
import { rateLimiter } from 'hono-rate-limiter';

import type Crowi from 'src/crowi';
import { TWO_FACTOR_INVALID_BODY } from 'src/hono/handlers/_helpers/two-factor-errors';
import { coerceStringArray, getCrowiConfigNamespace } from 'src/util/admin-config';
import { resolveClientIp } from 'src/util/client-ip';

export const PREAUTH_IP_WINDOW_MS = 5 * 60 * 1000;
export const PREAUTH_IP_CAP = 20;

/** The caller's address, only when a trusted proxy configuration lets one be trusted; `null` otherwise. */
export function resolvePreauthClientIp(crowi: Crowi, c: Context): string | null {
  const trustedCidrs = coerceStringArray(getCrowiConfigNamespace(crowi)['security:trustedProxyCidrs']);
  if (trustedCidrs.length === 0) return null;
  // `env.incoming` is absent for an in-process dispatch, which has no peer.
  const peer = (c.env as { incoming?: unknown } | undefined)?.incoming ? (getConnInfo(c).remote.address ?? null) : null;
  return resolveClientIp({ peer, forwardedFor: c.req.header('x-forwarded-for'), trustedCidrs }).ip;
}

export function createPreauthIpLimit(crowi: Crowi): MiddlewareHandler {
  return rateLimiter({
    windowMs: PREAUTH_IP_WINDOW_MS,
    limit: PREAUTH_IP_CAP,
    // Also suppresses `Retry-After`, which would reveal that a challenge is being worked on.
    standardHeaders: false,
    skip: (c) => resolvePreauthClientIp(crowi, c) === null,
    keyGenerator: (c) => resolvePreauthClientIp(crowi, c) ?? '',
    handler: (c) => c.json(TWO_FACTOR_INVALID_BODY, 401),
  });
}
