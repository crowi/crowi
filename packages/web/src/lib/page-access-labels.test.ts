import { m } from '@paraglide/messages.js';
import { describe, expect, it } from 'vitest';
import { levelLabel, levelsFor, principalText, principalTypeLabel } from './page-access-labels';

describe('page access labels', () => {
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
    expect(principalText({ principalType: 'role', principalId: everyone }, everyone, {})).toBe(m['edit.page_access.principal_everyone']());
    expect(principalText({ principalType: 'linkClaimant', principalId: '*' }, everyone, {})).toBe(m['edit.page_access.principal_link_holder']());
    expect(principalText({ principalType: 'role', principalId: 'r1' }, everyone, { r1: 'Writers' })).toBe(`${m['edit.page_access.principal_role']()} Writers`);
    // A Role the policy read could not name (inactive or deleted) is shown as unknown, by id.
    expect(principalText({ principalType: 'role', principalId: 'r2' }, everyone, { r1: 'Writers' })).toBe(m['edit.page_access.role_unknown']({ id: 'r2' }));
  });
});
