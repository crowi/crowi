import type { AdminUserListItem } from '@crowi/api-contract';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as m from '@paraglide/messages.js';
import { AdminMailError } from '@/lib/use-admin-users';

// Pure component tests: every mutation hook this file's dialogs use is
// mocked, real paraglide messages are used (aliased in vitest.config.ts),
// mirroring `linked-accounts-section.test.tsx`'s convention.
const { useEditAdminUser, useInviteAdminUsers, useUpdateAdminUserEmail, useUnlinkAdminUserIdentity, editMutateAsync, unlinkMutate } = vi.hoisted(() => ({
  useEditAdminUser: vi.fn(),
  useInviteAdminUsers: vi.fn(),
  useUpdateAdminUserEmail: vi.fn(),
  useUnlinkAdminUserIdentity: vi.fn(),
  editMutateAsync: vi.fn(),
  unlinkMutate: vi.fn(),
}));

vi.mock('@/lib/use-admin-users', async () => {
  const actual = await vi.importActual<typeof import('@/lib/use-admin-users')>('@/lib/use-admin-users');
  return { ...actual, useEditAdminUser, useInviteAdminUsers, useUpdateAdminUserEmail, useUnlinkAdminUserIdentity };
});

import {
  EditUserDialog,
  InviteUsersDialog,
  ResetPasswordConfirmDialog,
  ResetPasswordResultDialog,
  UnlinkIdentityDialog,
  type UnlinkIdentityTarget,
  UpdateEmailDialog,
} from './user-action-dialogs';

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

beforeEach(() => {
  vi.clearAllMocks();
  useEditAdminUser.mockReturnValue({ mutateAsync: editMutateAsync, reset: vi.fn(), isPending: false, isError: false, error: null });
  useInviteAdminUsers.mockReturnValue({ mutateAsync: vi.fn(), reset: vi.fn(), isPending: false, isError: false, error: null });
  useUpdateAdminUserEmail.mockReturnValue({ mutateAsync: vi.fn(), reset: vi.fn(), isPending: false, isError: false, error: null });
  useUnlinkAdminUserIdentity.mockReturnValue({
    mutate: unlinkMutate,
    reset: vi.fn(),
    isPending: false,
    isSuccess: false,
    isError: false,
    error: null,
    data: undefined,
  });
});

afterEach(cleanup);

describe('EditUserDialog (AC-3: name only)', () => {
  it('renders the name field but no email field', () => {
    render(<EditUserDialog user={makeUser()} onOpenChange={vi.fn()} />);

    expect(screen.getByLabelText('名前')).toBeInTheDocument();
    expect(screen.queryByLabelText('メール')).not.toBeInTheDocument();
  });

  it('submits only { name } — never an email field', async () => {
    render(<EditUserDialog user={makeUser()} onOpenChange={vi.fn()} />);

    fireEvent.change(screen.getByLabelText('名前'), { target: { value: 'Renamed' } });
    fireEvent.click(screen.getByRole('button', { name: '保存' }));

    expect(editMutateAsync).toHaveBeenCalledWith({ id: 'u1', body: { name: 'Renamed' } });
  });
});

describe('UnlinkIdentityDialog (AC-10)', () => {
  const target: UnlinkIdentityTarget = { user: makeUser({ linkedProviders: ['google'] }), provider: 'google', providerLabel: 'Google' };

  it('asks for confirmation before unlinking, using the display label (not the raw slug)', () => {
    render(<UnlinkIdentityDialog target={target} onOpenChange={vi.fn()} />);

    expect(screen.getByText('Google の連携を解除しますか?')).toBeInTheDocument();
    expect(unlinkMutate).not.toHaveBeenCalled();
  });

  it('calls the mutation with { id, provider } on confirm', () => {
    render(<UnlinkIdentityDialog target={target} onOpenChange={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: '実行' }));

    expect(unlinkMutate).toHaveBeenCalledWith({ id: 'u1', provider: 'google' });
  });

  it.each([
    [null, '連携を解除しました。パスワードは変わりません。'],
    ['mailed', 'パスワード再設定のリンクを dave@example.com に送りました。本人のログインはサインアウトされました'],
    ['mail-failed', '再設定のリンクを送れませんでした。後で『パスワードリセット』から送り直してください'],
  ])('reports passwordSetup %s without showing any password', (passwordSetup, text) => {
    useUnlinkAdminUserIdentity.mockReturnValue({
      mutate: unlinkMutate,
      reset: vi.fn(),
      isPending: false,
      isSuccess: true,
      isError: false,
      error: null,
      data: { user: target.user, passwordSetup },
    });

    render(<UnlinkIdentityDialog target={target} onOpenChange={vi.fn()} />);

    expect(screen.getByText(text)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('surfaces a server refusal (e.g. CANNOT_UNLINK_SELF) without switching to the result view', () => {
    useUnlinkAdminUserIdentity.mockReturnValue({
      mutate: unlinkMutate,
      reset: vi.fn(),
      isPending: false,
      isSuccess: false,
      isError: true,
      error: Object.assign(new Error('An admin cannot unlink their own federated identity from here'), { code: 'CANNOT_UNLINK_SELF' }),
      data: undefined,
    });

    render(<UnlinkIdentityDialog target={target} onOpenChange={vi.fn()} />);

    expect(screen.getByText('An admin cannot unlink their own federated identity from here')).toBeInTheDocument();
    expect(screen.getByText('Google の連携を解除しますか?')).toBeInTheDocument();
  });

  // Regression: `page.tsx` passes `target` as a fresh object literal on every
  // render, and a successful unlink's `onSuccess` invalidates the list query
  // the parent reads — guaranteeing a parent re-render while the dialog is
  // still open. An identity-keyed reset effect would fire on THAT re-render
  // too, reset()-ing the mutation and flipping the dialog back to the
  // confirm step before the admin could read the result. The
  // effect must key off `target.user._id` / `target.provider`, not `target`
  // itself, so a same-identity object with a new reference does not re-fire it.
  it('keeps showing the result after a parent re-render that passes a new (but same-identity) target object', () => {
    const resetSpy = vi.fn();
    useUnlinkAdminUserIdentity.mockReturnValue({
      mutate: unlinkMutate,
      reset: resetSpy,
      isPending: false,
      isSuccess: true,
      isError: false,
      error: null,
      data: { user: target.user, passwordSetup: 'mailed' },
    });

    const { rerender } = render(<UnlinkIdentityDialog target={target} onOpenChange={vi.fn()} />);
    expect(screen.getByText(/dave@example.com に送りました/)).toBeInTheDocument();
    // The mount-time effect run (clearing stale state for a freshly-opened
    // target) is the one legitimate call. Pin it explicitly so the next
    // assertion is "still exactly one", not just "unchanged from an
    // unobserved prior count".
    expect(resetSpy).toHaveBeenCalledTimes(1);

    // Same user id / provider, but a NEW object reference — exactly what
    // `page.tsx` produces on a re-render triggered by the mutation's own
    // `onSuccess` (it invalidates the list query the parent reads).
    rerender(<UnlinkIdentityDialog target={{ ...target }} onOpenChange={vi.fn()} />);

    expect(resetSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText(/dave@example.com に送りました/)).toBeInTheDocument();
  });

  it('clears the mutation state (reset) when the result step is closed, so the result does not linger', () => {
    const resetSpy = vi.fn();
    const onOpenChange = vi.fn();
    useUnlinkAdminUserIdentity.mockReturnValue({
      mutate: unlinkMutate,
      reset: resetSpy,
      isPending: false,
      isSuccess: true,
      isError: false,
      error: null,
      data: { user: target.user, passwordSetup: 'mailed' },
    });

    render(<UnlinkIdentityDialog target={target} onOpenChange={onOpenChange} />);
    fireEvent.click(screen.getByRole('button', { name: '閉じる' }));

    // Radix's own AlertDialogAction dismissal (uncontrolled `open` in this
    // test double) can route through the close handler more than once; what
    // matters is that it is reset at all — before this fix it was never
    // called on close, leaving the result in mutation state.
    expect(resetSpy).toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe('ResetPasswordResultDialog', () => {
  it('names the address the link went to and shows no password field', () => {
    render(<ResetPasswordResultDialog sentTo="dave@example.com" pending={false} errorMessage={null} onOpenChange={vi.fn()} />);

    expect(screen.getByText(/^dave@example.com に再設定のリンクを送りました。.*今のパスワードは使えなくなりました。/)).toBeInTheDocument();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it.each(['MAIL_DELIVERY_FAILED', 'MAIL_NOT_CONFIGURED'] as const)('shows the localized message of %s', (code) => {
    const { message } = new AdminMailError(code);
    render(<ResetPasswordResultDialog sentTo={null} pending={false} errorMessage={message} onOpenChange={vi.fn()} />);

    expect(message).toMatch(code === 'MAIL_DELIVERY_FAILED' ? /^メールを送れませんでした/ : /^メールが設定されていません/);
    expect(screen.getByRole('alert')).toHaveTextContent(message);
  });
});

describe('InviteUsersDialog', () => {
  it('says an invitation is mailed and offers no choice about it', () => {
    render(<InviteUsersDialog open onOpenChange={vi.fn()} />);

    expect(screen.getByText(/招待メールを送ります/)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  });
});

describe('passkey notices for administrators (AC-17)', () => {
  const user = makeUser();
  const target: UnlinkIdentityTarget = { user, provider: 'google', providerLabel: 'Google' };

  it('asks before resetting, naming the person, and does nothing on cancel', () => {
    const onConfirm = vi.fn();
    const onOpenChange = vi.fn();
    render(<ResetPasswordConfirmDialog user={user} onConfirm={onConfirm} onOpenChange={onOpenChange} />);

    expect(screen.getByText(m['passkey.s41']({ name: 'Dave' }))).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: m['admin.users.action.confirm_cancel']() }));

    expect(onConfirm).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('confirms only on the confirm button', () => {
    const onConfirm = vi.fn();
    render(<ResetPasswordConfirmDialog user={user} onConfirm={onConfirm} onOpenChange={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: m['admin.users.action.confirm_confirm']() }));

    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it('says every key was removed after a reset, and may have been after a mail failure', () => {
    render(<ResetPasswordResultDialog sentTo="dave@example.com" pending={false} errorMessage={null} onOpenChange={vi.fn()} />);
    expect(screen.getByText(m['passkey.s42']())).toBeInTheDocument();
    cleanup();

    render(<ResetPasswordResultDialog sentTo={null} pending={false} errorMessage="failed" onOpenChange={vi.fn()} />);
    expect(screen.getByText(m['passkey.s43']())).toBeInTheDocument();
    expect(screen.queryByText(m['passkey.s42']())).toBeNull();
  });

  it('warns before unlinking that a password setup removes the keys', () => {
    render(<UnlinkIdentityDialog target={target} onOpenChange={vi.fn()} />);
    expect(screen.getByText(m['passkey.s47']())).toBeInTheDocument();
  });

  it.each([
    ['mailed', true, false],
    ['mail-failed', true, true],
    [null, false, false],
  ] as const)('reports the keys for passwordSetup %s', (passwordSetup, removed, recovery) => {
    useUnlinkAdminUserIdentity.mockReturnValue({
      mutate: unlinkMutate,
      reset: vi.fn(),
      isPending: false,
      isSuccess: true,
      isError: false,
      error: null,
      data: { passwordSetup, user },
    });
    render(<UnlinkIdentityDialog target={target} onOpenChange={vi.fn()} />);

    expect(screen.queryByText(m['passkey.s42']()) !== null).toBe(removed);
    expect(screen.queryByText(m['passkey.s43']()) !== null).toBe(recovery);
  });
});

describe('UpdateEmailDialog — imported placeholder', () => {
  it('starts empty with the hint for a placeholder, and with the address otherwise', () => {
    render(<UpdateEmailDialog user={makeUser({ email: 'imported-u1@import.invalid', hasPlaceholderEmail: true })} onOpenChange={vi.fn()} />);
    expect(screen.getByRole('textbox')).toHaveValue('');
    expect(screen.getByText(m['admin.users.imported_activation_hint']())).toBeInTheDocument();
    cleanup();

    render(<UpdateEmailDialog user={makeUser()} onOpenChange={vi.fn()} />);
    expect(screen.getByRole('textbox')).toHaveValue('dave@example.com');
    expect(screen.queryByText(m['admin.users.imported_activation_hint']())).not.toBeInTheDocument();
  });
});
