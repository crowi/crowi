import { type AdminPager, type AdminUserListItem, UserStatusEnum } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// AC-10: the row-level affordances (linked-identity icon, disabled email
// action, per-provider unlink items) live here, not in the dialogs the
// sibling `user-action-dialogs.test.tsx` already covers. `useAuthProviders`
// is mocked wholesale (mirrors `linked-accounts-section.test.tsx`) so this
// stays a pure component test with no QueryClientProvider needed.
const { useAuthProviders } = vi.hoisted(() => ({ useAuthProviders: vi.fn() }));
vi.mock('@/lib/use-auth-providers', () => ({ useAuthProviders }));
// The invited row's resend button holds a mutation; mocked for the same reason.
vi.mock('@/lib/use-admin-users', () => ({ useResendAdminInvite: () => ({ mutate: vi.fn(), isPending: false }) }));

import { TooltipProvider } from '@/components/ui/tooltip';
import { UsersTable } from './users-table';

function makeUser(overrides: Partial<AdminUserListItem> = {}): AdminUserListItem {
  return {
    _id: 'u1',
    id: 'u1',
    username: 'dave',
    name: 'Dave',
    email: 'dave@example.com',
    image: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    admin: false,
    linkedProviders: [],
    home: { state: 'done', code: null },
    twoFactor: { enabled: false, passkeyCount: 0, backupCodesSaved: null },
    ...overrides,
  };
}

const PAGER: AdminPager = { page: 1, pagesCount: 1, pages: [1], total: 1, previous: null, previousDots: false, next: null, nextDots: false };

beforeEach(() => {
  // Radix dropdown primitives call these in jsdom, which lacks them.
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};

  useAuthProviders.mockReturnValue({ data: [{ name: 'google', buttonLabel: 'Google' }] });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

/** Opens the row's dotmenu for the (single) user rendered in the table. */
function openRowMenu() {
  const trigger = screen.getByLabelText(m['admin.users.action.menu_open']());
  fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
  fireEvent.click(trigger);
}

/** The badge wrapper around the linked-provider marks — reached via its sr-only label. */
function linkedIdentityBadge(providers: string): HTMLElement {
  const label = screen.getByText(m['admin.users.linked_identity_label']({ providers }));
  if (!label.parentElement) throw new Error('linked-identity badge has no wrapper element');
  return label.parentElement;
}

describe('UsersTable — linked-identity icon (AC-10)', () => {
  it('shows the linked-identity marker for a user with a federated identity', () => {
    render(<UsersTable users={[makeUser({ linkedProviders: ['google'] })]} pager={PAGER} onPageChange={vi.fn()} />);

    expect(screen.getByText(m['admin.users.linked_identity_label']({ providers: 'Google' }))).toBeInTheDocument();
  });

  it('shows nothing for a user with no linked identity', () => {
    render(<UsersTable users={[makeUser({ linkedProviders: [] })]} pager={PAGER} onPageChange={vi.fn()} />);

    expect(screen.queryByText(m['admin.users.linked_identity_label']({ providers: 'Google' }))).not.toBeInTheDocument();
  });

  it('falls back to the raw provider slug when the plugin is no longer installed', () => {
    render(<UsersTable users={[makeUser({ linkedProviders: ['saml'] })]} pager={PAGER} onPageChange={vi.fn()} />);

    expect(screen.getByText(m['admin.users.linked_identity_label']({ providers: 'saml' }))).toBeInTheDocument();
  });

  it("draws the provider's own brand mark instead of the generic link icon", () => {
    render(<UsersTable users={[makeUser({ linkedProviders: ['google'] })]} pager={PAGER} onPageChange={vi.fn()} />);

    const badge = linkedIdentityBadge('Google');
    expect(badge.querySelectorAll('svg')).toHaveLength(1);
    expect(badge.querySelector('.lucide-link-2')).not.toBeInTheDocument();
  });

  // A wrong logo is worse than a neutral one, so a provider we ship no mark
  // for keeps the generic link icon.
  it('keeps the generic link icon for a provider we ship no mark for', () => {
    render(<UsersTable users={[makeUser({ linkedProviders: ['saml'] })]} pager={PAGER} onPageChange={vi.fn()} />);

    expect(linkedIdentityBadge('saml').querySelector('.lucide-link-2')).toBeInTheDocument();
  });

  it('draws one mark per linked provider', () => {
    render(<UsersTable users={[makeUser({ linkedProviders: ['google', 'saml'] })]} pager={PAGER} onPageChange={vi.fn()} />);

    const badge = linkedIdentityBadge('Google, saml');
    expect(badge.querySelectorAll('svg')).toHaveLength(2);
    expect(badge.querySelectorAll('.lucide-link-2')).toHaveLength(1);
  });
});

describe('UsersTable — row menu on a linked user (AC-10)', () => {
  it('disables "Change email" with a hint, and does not fire onAction when clicked', () => {
    const onAction = vi.fn();
    render(<UsersTable users={[makeUser({ linkedProviders: ['google'] })]} pager={PAGER} onPageChange={vi.fn()} onAction={onAction} />);
    openRowMenu();

    const item = screen.getByRole('menuitem', { name: m['admin.users.action.update_email']() });
    expect(item).toHaveAttribute('title', m['admin.users.action.update_email_locked_hint']());
    expect(item).toHaveAttribute('aria-disabled', 'true');

    fireEvent.click(item);
    expect(onAction).not.toHaveBeenCalled();
  });

  it('leaves "Change email" enabled for a user with no linked identity', () => {
    const onAction = vi.fn();
    render(<UsersTable users={[makeUser({ linkedProviders: [] })]} pager={PAGER} onPageChange={vi.fn()} onAction={onAction} />);
    openRowMenu();

    const item = screen.getByRole('menuitem', { name: m['admin.users.action.update_email']() });
    expect(item).not.toHaveAttribute('title');
    expect(item).not.toHaveAttribute('aria-disabled');

    fireEvent.click(item);
    expect(onAction).toHaveBeenCalledWith({ kind: 'update-email', user: expect.objectContaining({ _id: 'u1' }) });
  });

  it('offers one "Unlink" item per linked provider, each firing onAction with its own provider + label', () => {
    const onAction = vi.fn();
    const user = makeUser({ linkedProviders: ['google', 'saml'] });
    render(<UsersTable users={[user]} pager={PAGER} onPageChange={vi.fn()} onAction={onAction} />);
    openRowMenu();

    const googleItem = screen.getByRole('menuitem', { name: m['admin.users.action.unlink_identity']({ provider: 'Google' }) });
    const samlItem = screen.getByRole('menuitem', { name: m['admin.users.action.unlink_identity']({ provider: 'saml' }) });
    expect(googleItem).toBeInTheDocument();
    expect(samlItem).toBeInTheDocument();

    fireEvent.click(googleItem);
    expect(onAction).toHaveBeenCalledWith({ kind: 'unlink-identity', user, provider: 'google', providerLabel: 'Google' });
  });

  it('renders no "Unlink" item for a user with no linked identity', () => {
    render(<UsersTable users={[makeUser({ linkedProviders: [] })]} pager={PAGER} onPageChange={vi.fn()} onAction={vi.fn()} />);
    openRowMenu();

    expect(screen.queryByRole('menuitem', { name: m['admin.users.action.unlink_identity']({ provider: 'Google' }) })).not.toBeInTheDocument();
  });

  it("disables the operating admin's own password reset, so a sole admin cannot remove their own password", () => {
    const onAction = vi.fn();
    const user = makeUser({ _id: 'admin1', id: 'admin1' });
    render(<UsersTable users={[user]} pager={PAGER} onPageChange={vi.fn()} onAction={onAction} currentUserId="admin1" />);
    openRowMenu();

    const item = screen.getByRole('menuitem', { name: m['admin.users.action.reset_password']() });
    expect(item).toHaveAttribute('title', m['admin.users.action.self_disabled_hint']());
    expect(item).toHaveAttribute('aria-disabled', 'true');

    fireEvent.click(item);
    expect(onAction).not.toHaveBeenCalled();
  });

  it("disables the operating admin's own unlink item, so a passwordless admin cannot lock themselves out from the row menu", () => {
    const onAction = vi.fn();
    const user = makeUser({ _id: 'admin1', id: 'admin1', linkedProviders: ['google'] });
    render(<UsersTable users={[user]} pager={PAGER} onPageChange={vi.fn()} onAction={onAction} currentUserId="admin1" />);
    openRowMenu();

    const item = screen.getByRole('menuitem', { name: m['admin.users.action.unlink_identity']({ provider: 'Google' }) });
    expect(item).toHaveAttribute('title', m['admin.users.action.self_disabled_hint']());
    expect(item).toHaveAttribute('aria-disabled', 'true');

    fireEvent.click(item);
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe('UsersTable — user home state (S-2)', () => {
  const active = (home: AdminUserListItem['home']) => makeUser({ status: UserStatusEnum.ACTIVE, home });

  it('shows nothing for an active user whose home page is ready', () => {
    render(<UsersTable users={[active({ state: 'done', code: null })]} pager={PAGER} onPageChange={vi.fn()} onAction={vi.fn()} />);
    expect(screen.queryByTestId('user-home-state')).toBeNull();
  });

  it('shows a pending or blocked home with its fixed code and a retry that fires onAction', () => {
    const onAction = vi.fn();
    const user = active({ state: 'blocked', code: 'HOME_PATH_OCCUPIED' });
    render(<UsersTable users={[user]} pager={PAGER} onPageChange={vi.fn()} onAction={onAction} />);
    const badge = screen.getByText(m['admin.users.home.state_blocked']());
    expect(badge).toHaveAttribute('title', 'HOME_PATH_OCCUPIED');
    fireEvent.click(screen.getByRole('button', { name: m['admin.users.home.retry']() }));
    expect(onAction).toHaveBeenCalledWith({ kind: 'retry-home', user });
  });

  it('shows a pending home without a retry button when the table takes no actions', () => {
    render(<UsersTable users={[active({ state: 'pending', code: 'home-create-failed' })]} pager={PAGER} onPageChange={vi.fn()} />);
    expect(screen.getByText(m['admin.users.home.state_pending']())).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: m['admin.users.home.retry']() })).toBeNull();
  });
});

describe('UsersTable — without a configured mail sender', () => {
  it('disables the invite resend button of an invited row', () => {
    const invited = makeUser({ status: UserStatusEnum.INVITED });
    render(
      <TooltipProvider>
        <UsersTable users={[invited]} pager={PAGER} onPageChange={vi.fn()} onAction={vi.fn()} mailUnavailable />
      </TooltipProvider>,
    );

    expect(screen.getByRole('button', { name: m['admin.users.action.resend_invite']() })).toBeDisabled();
  });

  it('disables the password reset item and ties it to the on-screen reason', () => {
    const onAction = vi.fn();
    render(<UsersTable users={[makeUser()]} pager={PAGER} onPageChange={vi.fn()} onAction={onAction} mailUnavailable mailNoticeId="mail-notice" />);
    openRowMenu();

    const item = screen.getByRole('menuitem', { name: m['admin.users.action.reset_password']() });
    expect(item).toHaveAttribute('aria-disabled', 'true');
    expect(item).toHaveAttribute('aria-describedby', 'mail-notice');
    fireEvent.click(item);
    expect(onAction).not.toHaveBeenCalled();
  });
});

describe('UsersTable — second factors', () => {
  const cell = () => screen.getByTestId('user-two-factor');
  const show = (overrides: Partial<AdminUserListItem> = {}) => render(<UsersTable users={[makeUser(overrides)]} pager={PAGER} onPageChange={vi.fn()} />);
  const openMenu = (overrides: Partial<AdminUserListItem>, props: { currentUserId?: string; mailUnavailable?: boolean } = {}) => {
    render(<UsersTable users={[makeUser(overrides)]} pager={PAGER} onPageChange={vi.fn()} onAction={onAction} {...props} />);
    openRowMenu();
  };
  const onAction = vi.fn();
  const item = () => screen.queryByRole('menuitem', { name: '2 段階認証を解除' });

  it.each([
    [{ enabled: true, passkeyCount: 2, backupCodesSaved: true }, ['2 段階認証: オン', '予備のコード: 保存済み', 'パスキー: 2 個']],
    [{ enabled: true, passkeyCount: 0, backupCodesSaved: false }, ['2 段階認証: オン', '予備のコード: 未保存', 'パスキー: 0 個']],
    [{ enabled: false, passkeyCount: 1, backupCodesSaved: null }, ['2 段階認証: オフ', 'パスキー: 1 個']],
  ])('shows %o under the status', (twoFactor, lines) => {
    show({ status: UserStatusEnum.ACTIVE, twoFactor });

    expect([...cell().querySelectorAll('p')].map((line) => line.textContent)).toEqual(lines);
  });

  it.each([UserStatusEnum.INVITED, UserStatusEnum.DELETED])('shows nothing on a row with status %s', (status) => {
    show({ status });

    expect(screen.queryByTestId('user-two-factor')).not.toBeInTheDocument();
  });

  it.each([
    { enabled: true, passkeyCount: 0, backupCodesSaved: false },
    { enabled: false, passkeyCount: 1, backupCodesSaved: null },
  ])('offers the removal for %o, even while mail is unavailable', (twoFactor) => {
    openMenu({ status: UserStatusEnum.ACTIVE, twoFactor }, { mailUnavailable: true });

    const offered = item();
    expect(offered).not.toHaveAttribute('data-disabled');
    fireEvent.click(offered!);
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ kind: 'reset-two-factor' }));
  });

  it('offers nothing for an account without a second factor', () => {
    openMenu({ status: UserStatusEnum.ACTIVE });

    expect(item()).not.toBeInTheDocument();
  });

  it("disables the removal on the administrator's own row", () => {
    openMenu({ status: UserStatusEnum.ACTIVE, twoFactor: { enabled: true, passkeyCount: 0, backupCodesSaved: true } }, { currentUserId: 'u1' });

    expect(item()).toHaveAttribute('data-disabled');
    expect(item()).toHaveAttribute('title', m['admin.users.action.self_disabled_hint']());
  });
});

describe('UsersTable — imported people', () => {
  const item = (label: string) => screen.getByRole('menuitem', { name: label });
  const imported = { imported: true as const, status: UserStatusEnum.SUSPENDED, email: 'imported-u1@import.invalid' };

  it('shows the badge, hides the placeholder and refuses activation and a reset until a real address is set', () => {
    render(<UsersTable users={[makeUser({ ...imported, hasPlaceholderEmail: true })]} pager={PAGER} onPageChange={vi.fn()} onAction={vi.fn()} />);

    expect(screen.getByText(m['admin.users.imported']())).toBeInTheDocument();
    expect(screen.getByText(m['admin.users.imported_email_placeholder']())).toBeInTheDocument();
    expect(screen.getByText(m['admin.users.imported_activation_hint']())).toBeInTheDocument();
    expect(screen.queryByText(imported.email)).not.toBeInTheDocument();
    openRowMenu();
    expect(item(m['admin.users.action.activate']())).toHaveAttribute('data-disabled');
    expect(item(m['admin.users.action.reset_password']())).toHaveAttribute('data-disabled');
  });

  it('allows activation once the address is real, and a reset only once active', () => {
    const onAction = vi.fn();
    render(<UsersTable users={[makeUser({ ...imported, email: 'dave@example.com' })]} pager={PAGER} onPageChange={vi.fn()} onAction={onAction} />);

    expect(screen.getByText(m['admin.users.imported_reset_hint']())).toBeInTheDocument();
    openRowMenu();
    expect(item(m['admin.users.action.reset_password']())).toHaveAttribute('data-disabled');
    fireEvent.click(item(m['admin.users.action.activate']()));
    expect(onAction).toHaveBeenCalledWith(expect.objectContaining({ kind: 'activate' }));
  });
});
