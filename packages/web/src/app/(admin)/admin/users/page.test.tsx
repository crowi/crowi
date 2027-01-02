import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { useMailSettings, idle, usersTable, resetMutate, statusMutate, dialogs } = vi.hoisted(() => ({
  resetMutate: vi.fn(),
  statusMutate: vi.fn(),
  dialogs: {
    confirm: undefined as undefined | { user: unknown; onConfirm: () => void; onOpenChange: (open: boolean) => void },
    action: undefined as undefined | { onConfirm: () => void },
    email: null as unknown,
  },
  useMailSettings: vi.fn(),
  idle: () => ({ mutate: vi.fn(), reset: vi.fn(), isPending: false, error: null, data: undefined }),
  usersTable: vi.fn((_props: { mailUnavailable?: boolean }) => null),
}));

vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }), useSearchParams: () => new URLSearchParams() }));
vi.mock('@/lib/use-auth', () => ({ useAuth: () => ({ user: { id: 'me' } }) }));
vi.mock('@/lib/use-admin-mail-settings', () => ({ useMailSettings }));
vi.mock('@/lib/use-admin-users', () => ({
  useAdminUsers: () => ({ data: { users: [], pager: {} }, isLoading: false, error: null, isFetching: false }),
  useDeleteAdminUser: idle,
  useResetAdminUserPassword: () => ({ ...idle(), mutate: resetMutate }),
  useRetryUserHome: idle,
  useToggleAdminRole: idle,
  useToggleAdminStatus: () => ({ ...idle(), mutate: statusMutate }),
}));
vi.mock('@/components/admin/users-table', () => ({ UsersTable: usersTable }));
vi.mock('@/components/admin/user-action-dialogs', () => ({
  ConfirmActionDialog: (props: { onConfirm: () => void }) => {
    dialogs.action = props;
    return null;
  },
  EditUserDialog: () => null,
  InviteUsersDialog: () => null,
  ResetPasswordConfirmDialog: (props: { user: unknown; onConfirm: () => void; onOpenChange: (open: boolean) => void }) => {
    dialogs.confirm = props;
    return null;
  },
  ResetPasswordResultDialog: () => null,
  UnlinkIdentityDialog: () => null,
  UpdateEmailDialog: (props: { user: unknown }) => {
    dialogs.email = props.user;
    return null;
  },
  userLabel: () => '',
}));

import * as m from '@paraglide/messages.js';
import AdminUsersPage from './page';

afterEach(cleanup);

describe('AdminUsersPage mail readiness', () => {
  it.each([false, true])('with ready=%s, offers the mailing actions accordingly', (ready) => {
    useMailSettings.mockReturnValue({ data: { ready } });
    render(<AdminUsersPage />);

    const invite = screen.getByRole('button', { name: m['admin.users.action.invite']() });
    const link = screen.queryByRole('link', { name: m['admin.users.action.mail_settings_link']() });
    expect(usersTable.mock.lastCall?.[0].mailUnavailable).toBe(!ready);
    if (ready) {
      expect(invite).toBeEnabled();
      expect(link).not.toBeInTheDocument();
    } else {
      expect(invite).toBeDisabled();
      expect(invite).toHaveAccessibleDescription(new RegExp(m['admin.users.action.mail_unavailable_hint']()));
      expect(link).toHaveAttribute('href', '/admin/mail');
    }
  });
});

describe('AdminUsersPage password reset (AC-17)', () => {
  const user = { _id: 'u2' };
  const choose = () => {
    useMailSettings.mockReturnValue({ data: { ready: true } });
    render(<AdminUsersPage />);
    act(() => {
      (usersTable.mock.lastCall![0] as unknown as { onAction: (a: unknown) => void }).onAction({ kind: 'reset-password', user });
    });
  };

  beforeEach(() => resetMutate.mockReset());

  it('sends nothing until confirmed, and nothing at all on cancel', () => {
    choose();
    expect(dialogs.confirm?.user).toBe(user);
    act(() => dialogs.confirm!.onOpenChange(false));

    expect(resetMutate).not.toHaveBeenCalled();
    expect(dialogs.confirm?.user).toBeNull();
  });

  it('resets the same user once confirmed, and closes the confirmation', () => {
    choose();
    act(() => dialogs.confirm!.onConfirm());

    expect(resetMutate).toHaveBeenCalledWith({ id: 'u2' });
    expect(dialogs.confirm?.user).toBeNull();
  });
});

describe('AdminUsersPage imported person', () => {
  const imported = { _id: 'u3', imported: true };
  const choose = (kind: string, user: object) => {
    act(() => {
      (usersTable.mock.lastCall![0] as unknown as { onAction: (a: unknown) => void }).onAction({ kind, user });
    });
  };

  it('takes a real address, then activation, then a password reset, all for the same account', () => {
    statusMutate.mockReset();
    resetMutate.mockReset();
    useMailSettings.mockReturnValue({ data: { ready: true } });
    render(<AdminUsersPage />);

    const placeholder = { ...imported, hasPlaceholderEmail: true };
    choose('update-email', placeholder);
    expect(dialogs.email).toBe(placeholder);

    choose('activate', imported);
    act(() => dialogs.action!.onConfirm());
    expect(statusMutate).toHaveBeenCalledWith({ id: 'u3', nextStatus: 'active' }, expect.anything());

    choose('reset-password', imported);
    act(() => dialogs.confirm!.onConfirm());
    expect(resetMutate).toHaveBeenCalledWith({ id: 'u3' });
  });
});
