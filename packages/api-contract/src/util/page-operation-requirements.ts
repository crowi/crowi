import type { PagePermissionLevelSchema } from '../schemas/admin/roles';
import type { Scope } from '../schemas/oauth';
import type { z } from '@hono/zod-openapi';

type PagePermissionLevel = z.infer<typeof PagePermissionLevelSchema>;

export type PageOperationRequirement = {
  readonly level: PagePermissionLevel;
  readonly scope: Scope;
  readonly webOnly: boolean;
};

/**
 * What a credential needs to perform each Page operation: the account level on the Page, the scope that covers the
 * route, and whether only a Web session may perform it. Route guards and the caller-access projection both read
 * this table, so a route and the access it advertises cannot disagree.
 */
export const PAGE_OPERATION_REQUIREMENTS = {
  readContent: { level: 'read', scope: 'pages:read', webOnly: false },
  addComment: { level: 'comment', scope: 'comments:write', webOnly: false },
  editContent: { level: 'edit', scope: 'pages:write', webOnly: false },
  revertRevision: { level: 'edit', scope: 'pages:write', webOnly: false },
  writeAttachments: { level: 'edit', scope: 'attachments:write', webOnly: false },
  changePolicy: { level: 'manage', scope: 'pages:write', webOnly: true },
} as const satisfies Record<string, PageOperationRequirement>;

export type PageOperation = keyof typeof PAGE_OPERATION_REQUIREMENTS;

/** The scope a level is represented by when a credential's level is capped by its scopes (`none` needs none). */
export const PAGE_LEVEL_SCOPE_REQUIREMENTS: Readonly<Record<Exclude<PagePermissionLevel, 'none'>, Scope>> = {
  read: PAGE_OPERATION_REQUIREMENTS.readContent.scope,
  comment: PAGE_OPERATION_REQUIREMENTS.addComment.scope,
  edit: PAGE_OPERATION_REQUIREMENTS.editContent.scope,
  manage: PAGE_OPERATION_REQUIREMENTS.editContent.scope,
};
