import type { Command } from 'commander';

import { authedFetch } from '../lib/http';
import { render, table } from '../lib/output';
import { requireProfile, rethrowPermissionReadError } from './_shared';

interface NamedRole {
  id?: string;
  name?: string;
}
interface MyRolesResponse {
  roles?: NamedRole[];
  implicitRoles?: NamedRole[];
}

/** An older server still guards this route with `profile:read`; its INSUFFICIENT_SCOPE answer gets this re-login hint. */
const PROFILE_READ_LOGIN_SCOPE = 'pages:read pages:write profile:read';

const names = (roles: NamedRole[] | undefined): string => (roles && roles.length > 0 ? roles.map((r) => r.name ?? r.id ?? '?').join(', ') : '-');

/** Register `crowi me` (`roles`). */
export function registerMe(program: Command): void {
  const me = program.command('me').description('Show information about the signed-in user');

  me.command('roles')
    .description('Show the Roles you belong to (explicit) and the ones everyone gets (implicit); needs no scope')
    .action(async (_options: unknown, command: Command) => {
      const { profile, globals } = requireProfile(command);
      let body: MyRolesResponse;
      try {
        body = await authedFetch<MyRolesResponse>(profile, 'GET', '/me/roles');
      } catch (err) {
        rethrowPermissionReadError(err, PROFILE_READ_LOGIN_SCOPE);
      }
      render(
        body,
        () =>
          table([
            ['roles', names(body.roles)],
            ['implicit', names(body.implicitRoles)],
          ]),
        globals,
      );
    });
}
