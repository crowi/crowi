import type { SelfAccessResponse } from '@crowi/api-contract';
import type { Command } from 'commander';

import { authedFetch, CliError, EXIT } from '../lib/http';
import { render, table, warn } from '../lib/output';
import { fetchCurrentPage } from '../lib/page-write';
import { ROLES_READ_LOGIN_SCOPE, requireProfile, rethrowNewerEndpointHint, rethrowPermissionReadError } from './_shared';

/** Re-login scope string for `access me`: the default scopes, which already cover `pages:read`. */
const SELF_ACCESS_LOGIN_SCOPE = 'pages:read pages:write';

const ID_PATTERN = /^[0-9a-f]{24}$/;

interface AccessSummaryView {
  authorityMode?: 'model' | 'legacy';
  canManage?: boolean;
}

async function resolvePageId(profile: Parameters<typeof fetchCurrentPage>[0], pathOrId: string): Promise<string> {
  const current = await fetchCurrentPage(profile, pathOrId);
  if (!current?.pageId) {
    throw new CliError(`page not found: ${pathOrId}`, { exitCode: EXIT.NOT_FOUND });
  }
  return current.pageId;
}

/**
 * `crowi access show <path-or-id>` — the page's access summary, its own
 * policy, and (for managers) the affected-pages preview. Composed here because
 * each MCP tool maps to exactly one route.
 */
async function runShow(pathOrId: string, command: Command): Promise<void> {
  const { profile, globals } = requireProfile(command);
  const pageId = await resolvePageId(profile, pathOrId);
  const base = `/pages/${pageId}/access`;

  let summary: AccessSummaryView;
  try {
    summary = await authedFetch<AccessSummaryView>(profile, 'GET', `${base}/summary`);
  } catch (err) {
    rethrowPermissionReadError(err, null);
  }

  if (summary.authorityMode === 'legacy') {
    warn('page policies are not in effect on this server');
    render({ summary, policy: null, affected: null }, undefined, globals);
    return;
  }

  try {
    const policy = await authedFetch<unknown>(profile, 'GET', `${base}/policy`);
    const affected = summary.canManage === true ? await authedFetch<unknown>(profile, 'GET', `${base}/affected`) : null;
    render({ summary, policy, affected }, undefined, globals);
  } catch (err) {
    rethrowPermissionReadError(err, null);
  }
}

/**
 * `crowi access check <path-or-id> [--user <userId>]` — the effective level of
 * the caller, or (admin with `roles:read`) of another user.
 */
async function runCheck(pathOrId: string, options: { user?: string }, command: Command): Promise<void> {
  const { profile, globals } = requireProfile(command);
  const pageId = await resolvePageId(profile, pathOrId);
  try {
    const body = await authedFetch<unknown>(profile, 'GET', `/pages/${pageId}/access/check`, {
      query: options.user ? { userId: options.user } : undefined,
    });
    render(body, undefined, globals);
  } catch (err) {
    rethrowPermissionReadError(err, options.user ? ROLES_READ_LOGIN_SCOPE : null);
  }
}

const roleNames = (roles: SelfAccessResponse['roles']): string => (roles.length > 0 ? roles.map((role) => `${role.name} (${role.id})`).join(', ') : '-');

const bindingList = (bindings: SelfAccessResponse['root']['bindings']): string =>
  bindings.length > 0 ? bindings.map((b) => `${b.principalType}:${b.principalId}=${b.bindingLevel}`).join(', ') : '-';

const trueOperations = (operations: Record<string, boolean>): string => {
  const names = Object.entries(operations)
    .filter(([, allowed]) => allowed)
    .map(([name]) => name);
  return names.length > 0 ? names.join(', ') : '-';
};

/** The human view of `GET /access/me`: one two-column table per section, the value meaning carried by the key. */
export function renderSelfAccess(body: SelfAccessResponse): string {
  const sections: string[] = [
    table([
      ['roles', roleNames(body.roles)],
      ['implicit roles', roleNames(body.implicitRoles)],
    ]),
    table([
      ['root bindings', bindingList(body.root.bindings)],
      ['root account level', body.root.accountLevel],
      ['root effective level', body.root.effectiveLevel],
      ['root createPage', String(body.root.operations.createPage)],
    ]),
  ];
  if (body.policies.length === 0) {
    sections.push('No readable policy anchors');
  }
  for (const policy of body.policies) {
    sections.push(
      table([
        ['path', policy.anchor.path],
        ['policy', policy.policyId],
        ['binding level', bindingList(policy.bindings)],
        ['account level', policy.accountLevel],
        ['effective level', policy.effectiveLevel],
        ['operations', trueOperations(policy.operations)],
      ]),
    );
  }
  if (body.next) sections.push(`Continue: crowi access me --after ${body.next}`);
  return sections.join('\n\n');
}

/** `crowi access me [--after <id>] [--limit <n>]` — your Roles, your level at the wiki default and one page of the readable policy anchors that name you. */
async function runMe(options: { after?: string; limit?: string }, command: Command): Promise<void> {
  const { profile, globals } = requireProfile(command);
  if (options.after !== undefined && !ID_PATTERN.test(options.after)) {
    throw new CliError('--after must be a 24-character lowercase hex id (the `next` of the previous page)', { exitCode: EXIT.INVALID });
  }
  let limit: number | undefined;
  if (options.limit !== undefined) {
    limit = /^\d+$/.test(options.limit) ? Number(options.limit) : Number.NaN;
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
      throw new CliError('--limit must be a whole number from 1 to 200', { exitCode: EXIT.INVALID });
    }
  }
  const query: Record<string, string | number> = {};
  if (options.after !== undefined) query.after = options.after;
  if (limit !== undefined) query.limit = limit;

  let body: SelfAccessResponse;
  try {
    body = await authedFetch<SelfAccessResponse>(profile, 'GET', '/access/me', { query: Object.keys(query).length > 0 ? query : undefined });
  } catch (err) {
    if (err instanceof CliError && err.status === 404) rethrowNewerEndpointHint(err, 'access me');
    rethrowPermissionReadError(err, SELF_ACCESS_LOGIN_SCOPE);
  }
  render(body, () => renderSelfAccess(body), globals);
}

/** Register the `access` command group (`show` / `check` / `me`). */
export function registerAccess(program: Command): void {
  const access = program.command('access').description('Inspect page-level access (policy, inheritance, effective level)');

  access
    .command('show')
    .description('Show a page access summary, its policy and (if you can manage it) the affected pages')
    .argument('<path-or-id>', 'page path or page id')
    .action(async (pathOrId: string, _options: unknown, command: Command) => runShow(pathOrId, command));

  access
    .command('check')
    .description('Show the effective access level on a page (another user needs an admin token with roles:read)')
    .argument('<path-or-id>', 'page path or page id')
    .option('--user <userId>', 'check this user instead of yourself')
    .action(async (pathOrId: string, options: { user?: string }, command: Command) => runCheck(pathOrId, options, command));

  access
    .command('me')
    .description('Show your Roles, your level at the wiki default and the readable pages whose policy names you (one page at a time)')
    .option('--after <id>', 'continue after this policy id (the `next` of the previous page)')
    .option('--limit <n>', 'page size, 1-200 (default 100)')
    .action(async (options: { after?: string; limit?: string }, command: Command) => runMe(options, command));
}
