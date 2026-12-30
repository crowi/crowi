/**
 * Permission read tools: each maps 1:1 to a route (`{param}` placeholders are filled from the input), so scope, admin
 * and authority checks all run in the dispatched Hono route. Every id is a lowercase 24-hex string and every object
 * is strict, so a malformed value (`..`, `?x=1`) is refused at the SDK boundary and never reaches a route.
 */
import { z } from 'zod';

import { generateNonce, okResult, wrapUntrusted } from '../result';
import type { ToolDescriptor } from '../server';

const IdField = (what: string) =>
  z
    .string()
    .regex(/^[0-9a-f]{24}$/)
    .describe(`${what} (24 lowercase hex characters).`);

const pageId = IdField('The page id');
const roleId = IdField('The role id');
const userId = IdField('The user id');
const after = IdField('Continue after this id: the `next` of the previous page').optional();
const limit = z.number().int().min(1).max(200).optional().describe('Page size, 1-200 (default 100).');

/**
 * The text carries display names, usernames and paths, so it is fenced as untrusted once per response; the
 * structured content is the route's response object as is.
 */
const jsonResult = (body: unknown) => {
  const structured = (body ?? {}) as Record<string, unknown>;
  return okResult(wrapUntrusted(JSON.stringify(structured, null, 2), generateNonce()), structured);
};

const readTool = (name: string, description: string, path: string, scope: string, shape: z.ZodRawShape): ToolDescriptor => ({
  name,
  description,
  method: 'GET',
  path,
  schema: z.object(shape).strict(),
  kind: 'query',
  scope,
  resultMapper: jsonResult,
});

const PAGING = 'Returns one page; pass the returned `next` as `after` to read the following page.';

export const accessTools: ToolDescriptor[] = [
  readTool(
    'crowi_get_page_access',
    "Get a page's access summary: `accountLevel` (your account's level on the page), `effectiveLevel` (the level this token can use: the account level capped by the token's scopes), `operations` (what this token may do on the page), whether you can manage it by account level (`canManage`), and whether its policy is its own or inherited (with the source).",
    '/pages/{pageId}/access/summary',
    'pages:read',
    { pageId },
  ),
  readTool(
    'crowi_get_page_access_policy',
    "Get a page's own access policy (the entries that grant access). Needs page-level permissions to be in effect.",
    '/pages/{pageId}/access/policy',
    'pages:read',
    { pageId },
  ),
  readTool(
    'crowi_get_page_access_affected',
    'Get the pages affected by changing this page policy. Only for callers who can manage the page.',
    '/pages/{pageId}/access/affected',
    'pages:read',
    { pageId },
  ),
  readTool(
    'crowi_check_page_access',
    "Get a user's access level on a page. Omit userId to check yourself: `evaluation` is `caller-credential`, `accountLevel` is your account's level, `effectiveLevel` the level this token can use (capped by its scopes) and `operations` what this token may do. Checking another user needs an admin token with the roles:read scope: `evaluation` is `target-account`, the levels are that account's own and `operations` is null.",
    '/pages/{pageId}/access/check',
    'pages:read (roles:read for another user)',
    { pageId, userId: userId.optional() },
  ),
  readTool('crowi_list_roles', `List Roles with their member counts (admin token with roles:read). ${PAGING}`, '/access-roles', 'roles:read', { after, limit }),
  readTool('crowi_get_role', 'Get one Role (admin token with roles:read).', '/access-roles/{roleId}', 'roles:read', { roleId }),
  readTool(
    'crowi_get_role_usage',
    `List the policies that reference a Role (admin token with roles:read). Paths of pages you cannot read are null. ${PAGING}`,
    '/access-roles/{roleId}/usage',
    'roles:read',
    { roleId, after, limit },
  ),
  readTool('crowi_list_role_members', `List the members of a Role (admin token with roles:read). ${PAGING}`, '/access-roles/{roleId}/members', 'roles:read', {
    roleId,
    after,
    limit,
  }),
  readTool(
    'crowi_get_user_roles',
    'Get the Roles a user belongs to, explicit and implicit (admin token with roles:read).',
    '/access-roles/users/{userId}',
    'roles:read',
    { userId },
  ),
  readTool('crowi_get_my_roles', 'Get the Roles you belong to: explicit memberships and implicit ones everyone gets.', '/me/roles', 'pages:read', {}),
  {
    ...readTool(
      'crowi_whoami',
      'Get the user you are signed in as and the credential this request used: its `kind` (`web`, `pat` or `oauth`) and the exact `scopes` it holds (no umbrella expansion). The email address is omitted for a token without `profile:read`.',
      '/auth/me',
      'none (authenticated caller)',
      {},
    ),
    returnsOwnProfile: true,
  },
  readTool(
    'crowi_get_my_access',
    `Get your own access overview: your explicit and implicit Roles, your level at the wiki default (\`root\`, with whether this token may create pages under it), and the readable pages whose own access policy names you or one of your Roles. \`bindingLevel\` is the level stored in a policy, \`accountLevel\` is your account's level, and \`effectiveLevel\` / \`operations\` are what this token may use. This is not every page that inherits a policy; read the target page for its current permissions. Each \`operations\` value is guidance as of this call; a write still checks authorization itself. ${PAGING}`,
    '/access/me',
    'pages:read',
    { after, limit },
  ),
];
