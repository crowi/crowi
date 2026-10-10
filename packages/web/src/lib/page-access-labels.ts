import type { PageAccessBinding } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';

const ROLE_LEVELS = ['read', 'comment', 'edit', 'manage'] as const;
const USER_LEVELS = ['none', 'read', 'comment', 'edit', 'manage'] as const;
/** R-5: a link holder never holds MANAGE. */
const LINK_HOLDER_LEVELS = ['read', 'comment', 'edit'] as const;

/** The levels a binding of this principal kind may hold: only a user can be lowered to none. */
export const levelsFor = (principalType: string): readonly string[] =>
  principalType === 'linkClaimant' ? LINK_HOLDER_LEVELS : principalType === 'user' ? USER_LEVELS : ROLE_LEVELS;

/** A permission level in words; a level this build does not know is shown as sent. */
export const levelLabel = (level: string): string => {
  switch (level) {
    case 'none':
      return m['edit.page_access.level_none']();
    case 'read':
      return m['edit.page_access.level_read']();
    case 'comment':
      return m['edit.page_access.level_comment']();
    case 'edit':
      return m['edit.page_access.level_edit']();
    case 'manage':
      return m['edit.page_access.level_manage']();
    default:
      return level;
  }
};

/** The kind of a binding's principal in words; an unknown kind is shown as sent. */
export const principalTypeLabel = (principalType: string): string => {
  switch (principalType) {
    case 'role':
      return m['edit.page_access.principal_role']();
    case 'user':
      return m['edit.page_access.principal_user']();
    case 'linkClaimant':
      return m['edit.page_access.principal_link_holder']();
    default:
      return principalType;
  }
};

/**
 * One binding's principal as a reader sees it: the link holder and everyone by name, a Role by the name in
 * `roleNames` or as an unknown Role, any other principal by kind and id.
 */
export const principalText = (
  row: Pick<PageAccessBinding, 'principalType' | 'principalId'>,
  everyoneRoleId: string | null,
  roleNames: Readonly<Record<string, string>> = {},
): string => {
  if (row.principalType === 'linkClaimant') return principalTypeLabel('linkClaimant');
  if (row.principalType === 'role' && row.principalId === everyoneRoleId) return m['edit.page_access.principal_everyone']();
  if (row.principalType === 'role') {
    const name = roleNames[row.principalId];
    return name === undefined ? m['edit.page_access.role_unknown']({ id: row.principalId }) : `${principalTypeLabel('role')} ${name}`;
  }
  return `${principalTypeLabel(row.principalType)} ${row.principalId}`;
};
