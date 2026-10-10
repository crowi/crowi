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
 * A Role or the link holder as a reader sees it: the link holder and everyone by name, any other Role by the name in
 * `roleNames` or as an unknown Role. A user binding is named from the user it binds instead.
 */
export const principalText = (
  row: { principalType: string; principalId: string },
  everyoneRoleId: string,
  roleNames: Readonly<Record<string, string>>,
): string => {
  if (row.principalType === 'linkClaimant') return principalTypeLabel('linkClaimant');
  if (row.principalId === everyoneRoleId) return m['edit.page_access.principal_everyone']();
  const name = roleNames[row.principalId];
  return name === undefined ? m['edit.page_access.role_unknown']({ id: row.principalId }) : `${principalTypeLabel('role')} ${name}`;
};
