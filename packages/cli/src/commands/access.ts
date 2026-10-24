import type { Command } from 'commander';

import { authedFetch, CliError, EXIT } from '../lib/http';
import { render, warn } from '../lib/output';
import { fetchCurrentPage } from '../lib/page-write';
import { ROLES_READ_LOGIN_SCOPE, requireProfile, rethrowPermissionReadError } from './_shared';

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

/** Register the `access` command group (`show` / `check`). */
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
}
