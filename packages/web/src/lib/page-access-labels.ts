import type { PrincipalNames, Role } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { type ResolvedUser, resolveNamed, userText } from '@/components/user-picker';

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

/** A Role in an administrator's Role chooser: one whose members a sign-in provider manages says so. */
export const adminRoleOptionName = (role: Pick<Role, 'displayName' | 'ownership'>): string => {
  switch (role.ownership.kind) {
    case 'owned':
      return m['admin.access.role_owned_suffix']({ name: role.displayName, provider: role.ownership.provider });
    case 'conflicted':
      return m['admin.access.role_conflicted_suffix']({ name: role.displayName });
    default:
      return role.displayName;
  }
};

/** No principal named: every Role but the link holder reads as unknown, every user by id. */
export const NO_PRINCIPAL_NAMES: PrincipalNames = { everyoneRoleId: '', roleNames: {}, userNames: {} };

/**
 * A binding's principal as a reader sees it: the link holder and everyone by name, any other Role by the name in
 * `roleNames` or as an unknown Role, and a user by `resolveUser` (by default the names the server sent) or by id when
 * unknown.
 */
export const principalLabel = (
  binding: { principalType: string; principalId: string },
  names: PrincipalNames,
  resolveUser: (id: string) => ResolvedUser = (id) => resolveNamed(names.userNames, id),
): string => {
  if (binding.principalType === 'user') return `${principalTypeLabel('user')} ${userText(resolveUser(binding.principalId), binding.principalId)}`;
  if (binding.principalType === 'linkClaimant') return principalTypeLabel('linkClaimant');
  if (binding.principalId === names.everyoneRoleId) return m['edit.page_access.principal_everyone']();
  const name = names.roleNames[binding.principalId];
  return name === undefined ? m['edit.page_access.role_unknown']({ id: binding.principalId }) : `${principalTypeLabel('role')} ${name}`;
};
