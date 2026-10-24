import type { Command } from 'commander';

import { authedFetch } from '../lib/http';
import { render } from '../lib/output';
import { ROLES_READ_LOGIN_SCOPE, requireProfile, rethrowPermissionReadError } from './_shared';

interface PagingOptions {
  after?: string;
  limit?: string;
}

async function runRead(path: string, query: Record<string, string | undefined>, command: Command): Promise<void> {
  const { profile, globals } = requireProfile(command);
  try {
    const body = await authedFetch<unknown>(profile, 'GET', path, { query });
    render(body, undefined, globals);
  } catch (err) {
    rethrowPermissionReadError(err, ROLES_READ_LOGIN_SCOPE);
  }
}

function withPaging(cmd: Command): Command {
  return cmd.option('--after <id>', 'continue after this id (the `next` of the previous page)').option('--limit <n>', 'page size (1-200, default 100)');
}

/** Register the `roles` command group. Paging commands fetch one page and leave `next` in the JSON. */
export function registerRoles(program: Command): void {
  const roles = program.command('roles').description('Read Roles and their members (admin token with roles:read)');

  withPaging(roles.command('list').description('List Roles')).action(async (options: PagingOptions, command: Command) =>
    runRead('/access-roles', { after: options.after, limit: options.limit }, command),
  );

  roles
    .command('show')
    .description('Show a Role')
    .argument('<roleId>', 'role id')
    .action(async (roleId: string, _options: unknown, command: Command) => runRead(`/access-roles/${roleId}`, {}, command));

  withPaging(roles.command('usage').description('List the policies that reference a Role').argument('<roleId>', 'role id')).action(
    async (roleId: string, options: PagingOptions, command: Command) =>
      runRead(`/access-roles/${roleId}/usage`, { after: options.after, limit: options.limit }, command),
  );

  withPaging(roles.command('members').description('List the members of a Role').argument('<roleId>', 'role id')).action(
    async (roleId: string, options: PagingOptions, command: Command) =>
      runRead(`/access-roles/${roleId}/members`, { after: options.after, limit: options.limit }, command),
  );

  roles
    .command('user')
    .description('Show the Roles a user belongs to')
    .argument('<userId>', 'user id')
    .action(async (userId: string, _options: unknown, command: Command) => runRead(`/access-roles/users/${userId}`, {}, command));
}
