import type { CanonicalPageAccessBinding, LowercaseObjectIdHex } from 'src/models/page-access-canonical';
import { PAGE_PERMISSION_LEVELS, type PagePermissionLevel } from 'src/models/page-permission-level';
import { type BindingActor, evaluateBindingLevel } from './effective-binding-level';

const hex = (c: string) => c.repeat(24) as LowercaseObjectIdHex;
const USER = hex('a');
const OTHER = hex('b');
const ROLE = hex('c');
const PAGE = hex('d');

const role = (level: Exclude<PagePermissionLevel, 'none'>, id = ROLE): CanonicalPageAccessBinding => ({ principalType: 'role', principalId: id, level });
const user = (level: PagePermissionLevel, id = USER): CanonicalPageAccessBinding => ({ principalType: 'user', principalId: id, level });
const claim = (level: Exclude<PagePermissionLevel, 'none' | 'manage'>): CanonicalPageAccessBinding => ({
  principalType: 'linkClaimant',
  principalId: '*',
  level,
});

const actor = (over: Partial<BindingActor> = {}): BindingActor => ({ userId: USER, roleIds: new Set([ROLE]), claimPageIds: new Set(), ...over });

describe('evaluateBindingLevel', () => {
  it('AC-08: the maximum over held Roles, with none when nothing applies', () => {
    expect(evaluateBindingLevel(actor(), [], null)).toBe('none');
    expect(evaluateBindingLevel(actor({ roleIds: new Set() }), [role('edit')], null)).toBe('none');
    expect(evaluateBindingLevel(actor(), [role('comment'), role('edit', hex('e'))], null)).toBe('comment');
    expect(evaluateBindingLevel(actor({ roleIds: new Set([ROLE, hex('e')]) }), [role('comment'), role('edit', hex('e'))], null)).toBe('edit');
  });

  it.each(
    PAGE_PERMISSION_LEVELS.flatMap((exact) => PAGE_PERMISSION_LEVELS.filter((r) => r !== 'none').map((r) => [exact, r] as const)),
  )('AC-08: an exact user binding %s replaces a Role level %s', (exact, roleLevel) => {
    expect(evaluateBindingLevel(actor(), [role(roleLevel as Exclude<PagePermissionLevel, 'none'>), user(exact)], null)).toBe(exact);
  });

  it('a subject that names no User matches no exact binding and takes the Role maximum', () => {
    const bindings = [role('edit'), user('none'), user('manage', OTHER)];
    expect(evaluateBindingLevel(actor({ userId: null }), bindings, null)).toBe('edit');
  });

  it("AC-08: another user's exact binding does not apply", () => {
    expect(evaluateBindingLevel(actor(), [role('edit'), user('none', OTHER)], null)).toBe('edit');
  });

  it('AC-08: linkClaimant counts only for a claimed page and never structurally', () => {
    const bindings = [claim('edit')];
    expect(evaluateBindingLevel(actor(), bindings, null)).toBe('none');
    expect(evaluateBindingLevel(actor(), bindings, PAGE)).toBe('none');
    expect(evaluateBindingLevel(actor({ claimPageIds: new Set([PAGE]) }), bindings, PAGE)).toBe('edit');
    expect(evaluateBindingLevel(actor({ claimPageIds: new Set([PAGE]) }), bindings, null)).toBe('none');
  });

  it('AC-08: a claim and a Role combine by maximum, and an exact override beats both', () => {
    const a = actor({ claimPageIds: new Set([PAGE]) });
    expect(evaluateBindingLevel(a, [role('edit'), claim('read')], PAGE)).toBe('edit');
    expect(evaluateBindingLevel(a, [role('read'), claim('edit')], PAGE)).toBe('edit');
    expect(evaluateBindingLevel(a, [role('edit'), claim('edit'), user('read')], PAGE)).toBe('read');
    expect(evaluateBindingLevel(a, [role('edit'), claim('edit'), user('none')], PAGE)).toBe('none');
  });
});
