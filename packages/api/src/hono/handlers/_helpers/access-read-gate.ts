import { scopeSatisfies } from '@crowi/api-contract';
import type { Context } from 'hono';

import type { CrowiHonoBindings } from '../../app';

const ADMIN_REQUIRED_BODY = { error: { code: 'ADMIN_REQUIRED' as const, message: 'Admin permission required' as const } };

/**
 * The gate of a read that exposes other people's access: the explicit `roles:read` scope (the same 403 `requireScope`
 * answers) and then an active admin, for a Web session, PAT or OAuth token alike. `createJwtAuth` already refuses a
 * non-active user, so `admin === true` is all that is left to check. Returns the refusal, or `null` when the caller passes.
 */
export function refuseUnlessRolesReader(c: Context<CrowiHonoBindings>): Response | null {
  const authScopes = c.get('authScopes');
  if (!authScopes || !scopeSatisfies('roles:read', authScopes)) {
    c.header('WWW-Authenticate', 'Bearer error="insufficient_scope", scope="roles:read"');
    return c.json(
      {
        error: {
          code: 'INSUFFICIENT_SCOPE' as const,
          message: "This action requires the 'roles:read' scope.",
          details: { requiredScope: 'roles:read' as const },
        },
      },
      403,
    );
  }
  if (c.get('user')?.admin !== true) return c.json(ADMIN_REQUIRED_BODY, 403);
  return null;
}
