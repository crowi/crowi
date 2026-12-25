import * as m from '@paraglide/messages.js';
import { describe, expect, it } from 'vitest';
import { adminRoleOptionName, levelLabel, levelsFor, NO_PRINCIPAL_NAMES, principalLabel, principalTypeLabel } from './page-access-labels';

describe('page access labels', () => {
  it('names a Role in the administrator chooser with who manages its members', () => {
    const named = (ownership: Parameters<typeof adminRoleOptionName>[0]['ownership']) => adminRoleOptionName({ displayName: 'Writers', ownership });

    expect(named({ kind: 'unowned' })).toBe('Writers');
    expect(named({ kind: 'owned', provider: 'discord' })).toBe(m['admin.access.role_owned_suffix']({ name: 'Writers', provider: 'discord' }));
    expect(named({ kind: 'conflicted', providers: ['discord', 'other'] })).toBe(m['admin.access.role_conflicted_suffix']({ name: 'Writers' }));
  });

  it('names every level and principal kind in words, and shows an unknown value as sent', () => {
    expect(['none', 'read', 'comment', 'edit', 'manage'].map(levelLabel)).toEqual([
      m['edit.page_access.level_none'](),
      m['edit.page_access.level_read'](),
      m['edit.page_access.level_comment'](),
      m['edit.page_access.level_edit'](),
      m['edit.page_access.level_manage'](),
    ]);
    expect(['role', 'user', 'linkClaimant'].map(principalTypeLabel)).toEqual([
      m['edit.page_access.principal_role'](),
      m['edit.page_access.principal_user'](),
      m['edit.page_access.principal_link_holder'](),
    ]);
    expect(levelLabel('owner')).toBe('owner');
    expect(principalTypeLabel('group')).toBe('group');
  });

  it('offers none only to a user and never manage to a link holder', () => {
    expect(levelsFor('user')).toEqual(['none', 'read', 'comment', 'edit', 'manage']);
    expect(levelsFor('role')).toEqual(['read', 'comment', 'edit', 'manage']);
    expect(levelsFor('linkClaimant')).toEqual(['read', 'comment', 'edit']);
  });

  it('reads everyone and the link holder by name, and any other Role by the name the policy read gave it', () => {
    const everyone = 'e'.repeat(24);
    const names = { everyoneRoleId: everyone, roleNames: { r1: 'Writers' }, userNames: { u1: { name: 'Alice', username: 'alice' } } };
    expect(principalLabel({ principalType: 'role', principalId: everyone }, names)).toBe(m['edit.page_access.principal_everyone']());
    expect(principalLabel({ principalType: 'linkClaimant', principalId: '*' }, names)).toBe(m['edit.page_access.principal_link_holder']());
    expect(principalLabel({ principalType: 'role', principalId: 'r1' }, names)).toBe(`${m['edit.page_access.principal_role']()} Writers`);
    // A Role the policy read could not name (inactive or deleted) is shown as unknown, by id.
    expect(principalLabel({ principalType: 'role', principalId: 'r2' }, names)).toBe(m['edit.page_access.role_unknown']({ id: 'r2' }));
  });

  it('reads a user by the names sent, or by id under the user kind when unknown', () => {
    const names = { ...NO_PRINCIPAL_NAMES, userNames: { u1: { name: 'Alice', username: 'alice' } } };
    expect(principalLabel({ principalType: 'user', principalId: 'u1' }, names)).toBe(`${m['edit.page_access.principal_user']()} Alice (@alice)`);
    expect(principalLabel({ principalType: 'user', principalId: 'u2' }, names)).toBe(
      `${m['edit.page_access.principal_user']()} ${m['user_picker.unknown_user']({ id: 'u2' })}`,
    );
  });

  it('reads a deleted user binding as the shared label alone', () => {
    const names = { ...NO_PRINCIPAL_NAMES, userNames: { u1: { name: '', username: '', deleted: true as const } } };
    expect(principalLabel({ principalType: 'user', principalId: 'u1' }, names)).toBe(`${m['edit.page_access.principal_user']()} ${m['users.deleted_user']()}`);
  });
});
