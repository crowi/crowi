import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The Roles page with its real hooks: only the typed API client is faked, so what is checked is what the
 * page sends (paths, idempotency keys) and how it reacts to each response the server can give.
 */
const api = vi.hoisted(() => ({
  rolesGet: vi.fn(),
  rolePost: vi.fn(),
  rolePut: vi.fn(),
  roleDelete: vi.fn(),
  membersGet: vi.fn(),
  memberPost: vi.fn(),
  memberDelete: vi.fn(),
  usageGet: vi.fn(),
  usersGet: vi.fn(),
  candidatesGet: vi.fn(),
  externalKeysGet: vi.fn(),
  providersGet: vi.fn(),
}));

vi.mock('@/lib/api-client', () => ({
  apiClient: {
    admin: {
      // A read of active users is the add dialog; an unfiltered read is the user check after a refusal.
      users: { $get: (args: { query: { status?: string } }) => (args.query.status !== undefined ? api.candidatesGet(args) : api.usersGet(args)) },
      auth: { providers: { $get: api.providersGet } },
      roles: {
        $get: api.rolesGet,
        $post: api.rolePost,
        ':id': {
          $put: api.rolePut,
          $delete: api.roleDelete,
          members: { $get: api.membersGet, $post: api.memberPost, ':userId': { $delete: api.memberDelete } },
          usage: { $get: api.usageGet },
          'external-keys': { $get: api.externalKeysGet },
        },
      },
    },
  },
}));

import * as m from '@paraglide/messages.js';
import { levelLabel } from '@/lib/page-access-labels';
import AdminRolesPage from './page';

const respond = (status: number, body: unknown) => Promise.resolve({ status, json: async () => body });
const EDITORS = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const EVERYONE = 'eeeeeeeeeeeeeeeeeeeeeeee';
const USER = 'cccccccccccccccccccccccc';
const GONE_USER = 'dddddddddddddddddddddddd';
const NEW_USER = '999999999999999999999999';
const THIRD_USER = '888888888888888888888888';
const listedUser = (id: string, name: string, username: string) => ({
  _id: id,
  name,
  username,
  email: `${username}@example.com`,
  image: null,
  status: 2,
  admin: false,
  createdAt: '2026-09-01T00:00:00.000Z',
  linkedProviders: [],
  home: { state: 'done', code: null },
  twoFactor: { enabled: false, passkeyCount: 0, backupCodesSaved: null },
});
const role = (id: string, displayName: string, membership: 'explicit' | 'implicit-all', memberCount = 0) => ({
  ownership: { kind: 'unowned' } as Record<string, unknown>,
  id,
  displayName,
  normalizedName: displayName.toLowerCase(),
  description: '',
  color: null,
  order: 0,
  membership,
  protected: membership === 'implicit-all',
  status: 'active',
  memberCount,
});

const renderPage = () => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AdminRolesPage />
    </QueryClientProvider>,
  );
};

/** A Role row of the list: the whole row is the button, named by the Role first. */
const roleRow = (name: string) => screen.getByRole('button', { name: new RegExp(`^${name}`) });
const findRoleRow = (name: string) => screen.findByRole('button', { name: new RegExp(`^${name}`) });
const removeButton = (name: string) => screen.getByRole('button', { name: m['admin.roles.remove_member_named']({ name }) });
const candidatePage = (users: unknown[], total: number, next: number | null = null) => respond(200, { users, pager: { total, next } });

/** Open the add dialog from the member section. */
const openAddDialog = async () => {
  fireEvent.click(await screen.findByRole('button', { name: m['admin.roles.add_member']() }));
  return screen.findByRole('dialog');
};
/** Open the add dialog, tick the named users, and send the add. */
const addViaDialog = async (...names: string[]) => {
  const dialog = await openAddDialog();
  for (const name of names) fireEvent.click(await within(dialog).findByRole('checkbox', { name: new RegExp(name) }));
  fireEvent.click(within(dialog).getByRole('button', { name: m['admin.roles.add_dialog_submit']() }));
  return dialog;
};
const submitDialog = () => fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: m['admin.roles.add_dialog_submit']() }));

const keyOf = (call: unknown[]) => (call[0] as { header: { 'idempotency-key': string } }).header['idempotency-key'];
const status = () => screen.getByTestId('admin-operation-status');

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  api.rolesGet.mockImplementation(() =>
    respond(200, { items: [role(EDITORS, 'Editors', 'explicit', 2), role(EVERYONE, 'everyone', 'implicit-all')], next: null }),
  );
  api.membersGet.mockImplementation(() =>
    respond(200, {
      items: [
        { userId: USER, actorGeneration: 1, user: { _id: USER, username: 'alice', name: 'Alice', status: 2 } },
        { userId: GONE_USER, actorGeneration: 1, user: null },
      ],
      next: null,
    }),
  );
  api.usageGet.mockImplementation(({ param }: { param: { id: string } }) =>
    respond(200, {
      items:
        param.id === EVERYONE
          ? [{ health: 'healthy', policyId: 'f'.repeat(24), headRevision: '1'.repeat(24), level: 'manage', scope: 'root' }]
          : [
              {
                health: 'healthy',
                policyId: '2'.repeat(24),
                headRevision: '3'.repeat(24),
                level: 'edit',
                scope: { anchorPageId: '4'.repeat(24), path: '/team' },
              },
              {
                health: 'unhealthy',
                policyId: '5'.repeat(24),
                headRevision: '6'.repeat(24),
                code: 'count-mismatch',
                level: null,
                scope: { anchorPageId: '7'.repeat(24), path: null },
              },
            ],
      next: null,
      members: true,
    }),
  );
  api.candidatesGet.mockImplementation(() => candidatePage([listedUser(USER, 'Alice', 'alice'), listedUser(NEW_USER, 'Bob', 'bob')], 2));
  api.externalKeysGet.mockImplementation(() => respond(200, { items: [], next: null }));
  api.providersGet.mockImplementation(() => respond(200, { items: [] }));
});

afterEach(() => {
  cleanup();
});

describe('AdminRolesPage', () => {
  const openEditorsOwnedBy = async (ownership: Record<string, unknown>) => {
    api.rolesGet.mockImplementation(() => respond(200, { items: [{ ...role(EDITORS, 'Editors', 'explicit', 2), ownership }], next: null }));
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    await screen.findByRole('button', { name: m['admin.roles.remove_member_named']({ name: 'Alice (@alice)' }) });
  };

  it.each([
    [
      'owned',
      { kind: 'owned', provider: 'discord' },
      () => m['admin.roles.ownership_owned']({ provider: 'discord' }),
      () => m['admin.roles.ownership_owned_members']({ provider: 'discord' }),
    ],
    [
      'conflicted',
      { kind: 'conflicted', providers: ['discord', 'other'] },
      () => m['admin.roles.ownership_conflicted']({ providers: 'discord, other' }),
      () => m['admin.roles.ownership_conflicted_members'](),
    ],
  ])('marks an %s Role and disables adding and removing members, saying why', async (_kind, ownership, badge, reason) => {
    await openEditorsOwnedBy(ownership);

    expect(screen.getByTestId('role-ownership')).toHaveTextContent(badge());
    expect(screen.getByText(reason())).toBeInTheDocument();
    const add = screen.getByRole('button', { name: m['admin.roles.add_member']() });
    expect(add).toBeDisabled();
    expect(add).toHaveAccessibleDescription(reason());
    expect(removeButton('Alice (@alice)')).toBeDisabled();
    expect(removeButton('Alice (@alice)')).toHaveAccessibleDescription(reason());
  });

  it('leaves an unowned Role unmarked, with its member buttons enabled', async () => {
    await openEditorsOwnedBy({ kind: 'unowned' });

    expect(screen.queryByTestId('role-ownership')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: m['admin.roles.add_member']() })).toBeEnabled();
    expect(removeButton('Alice (@alice)')).toBeEnabled();
  });

  it('D-2b / D-5 の一覧 / everyone usage / 読み取れない設定の表示。E-1 の failed replay で members / usage / GET /admin/users の全頁 ID・status 照合（後続頁・不在）、再確認と key 維持、202 / 後続409表示', async () => {
    renderPage();
    // everyone: no member operations, "all authenticated users", and its root usage.
    fireEvent.click(await findRoleRow('everyone'));
    const members = await screen.findByRole('heading', { name: m['admin.roles.members_heading']() });
    expect(within(members.parentElement as HTMLElement).getByText(m['admin.roles.everyone_members']())).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: m['admin.roles.add_member']() })).not.toBeInTheDocument();
    expect(await screen.findByText(levelLabel('manage'))).toBeInTheDocument();
    expect(screen.getByText(m['admin.roles.scope_root']())).toBeInTheDocument();

    // An explicit Role: its usage by page and level, an entry that cannot be read, and a page the administrator cannot see.
    fireEvent.click(roleRow('Editors'));
    const usage = await screen.findByRole('list', { name: m['admin.roles.usage_heading']() });
    const teamRow = (await within(usage).findByText('/team')).closest('li') as HTMLElement;
    expect(teamRow).toHaveTextContent(levelLabel('edit'));
    const hiddenRow = within(usage).getByText(m['admin.roles.path_hidden']()).closest('li') as HTMLElement;
    expect(hiddenRow).toHaveTextContent(m['admin.roles.usage_unreadable']());
    expect(screen.getByTestId('usage-unreadable')).toHaveTextContent(m['admin.roles.usage_unreadable_note']());
    // Internal ids and integrity codes are not shown.
    expect(usage).not.toHaveTextContent('count-mismatch');
    expect(usage).not.toHaveTextContent('2'.repeat(24));

    // A replayed refusal of a membership add: members and usage are read again, and the user is looked up across every page by id.
    api.memberPost.mockImplementationOnce(() => respond(409, { error: { code: 'NOT_FOUND', message: 'Not found' } }));
    api.usersGet
      .mockImplementationOnce(() => respond(200, { users: [{ _id: 'x'.repeat(24), status: 2 }], pager: { next: 2 } }))
      .mockImplementationOnce(() => respond(200, { users: [{ _id: NEW_USER, status: 5 }], pager: { next: null } }));
    const membersBefore = api.membersGet.mock.calls.length;
    const usageBefore = api.usageGet.mock.calls.length;
    await addViaDialog('Bob');
    expect(await screen.findByTestId('user-recheck')).toHaveTextContent(m['admin.roles.user_recheck_found']({ userId: NEW_USER, status: '5' }));
    expect(api.memberPost.mock.calls[0][0]).toMatchObject({ param: { id: EDITORS }, json: { userId: NEW_USER } });
    expect(api.usersGet.mock.calls.map((call) => (call[0] as { query: { page: string; limit: string } }).query)).toEqual([
      { page: '1', limit: '100' },
      { page: '2', limit: '100' },
    ]);
    await waitFor(() => {
      expect(api.membersGet.mock.calls.length).toBeGreaterThan(membersBefore);
      expect(api.usageGet.mock.calls.length).toBeGreaterThan(usageBefore);
    });
    // Not in any page of the list: said so, without a search by text.
    api.memberPost.mockImplementationOnce(() => respond(409, { error: { code: 'ACTOR_GENERATION_STALE', message: 'stale' } }));
    api.usersGet.mockImplementationOnce(() => respond(200, { users: [], pager: { next: null } }));
    // A refused user stays selected in the open dialog, so the add is sent again from there.
    submitDialog();
    await waitFor(() => expect(screen.getByTestId('user-recheck')).toHaveTextContent(m['admin.roles.user_recheck_missing']({ userId: NEW_USER })));

    // A 202 is shown as applied-but-waiting, and the status check resends the very same key.
    api.memberPost.mockImplementation(() => respond(202, { operationId: 'o'.repeat(24), outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' }));
    submitDialog();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_pending']({ operationId: 'o'.repeat(24) })));
    const pendingKey = keyOf(api.memberPost.mock.calls[api.memberPost.mock.calls.length - 1]);
    fireEvent.click(screen.getByRole('button', { name: m['admin.authorization.recheck']() }));
    await waitFor(() => expect(keyOf(api.memberPost.mock.calls[api.memberPost.mock.calls.length - 1])).toBe(pendingKey));
    // Every other request so far had its own key.
    const keys = api.memberPost.mock.calls.map(keyOf);
    expect(new Set(keys).size).toBe(keys.length - 1);

    // A later, different request refused because the pending change holds the Role says so, and is not taken for the pending one.
    api.rolePut.mockImplementationOnce(() => respond(409, { error: { code: 'AUTHORIZATION_OPERATION_IN_PROGRESS', message: 'in progress' } }));
    fireEvent.change(screen.getByLabelText(m['admin.roles.field_description']()), { target: { value: 'new' } });
    fireEvent.click(screen.getByRole('button', { name: m['admin.common.submit']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_blocked_by_pending']()));
    expect(keyOf(api.rolePut.mock.calls[0])).not.toBe(pendingKey);
  });

  it('D-2a の編集は開始時の identity と値を基準にし、他の管理者の rename を再読込しても説明だけの保存に旧名への rename を含めない', async () => {
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    await screen.findByLabelText(m['admin.roles.field_description']());

    // Another administrator renames the Role; the reload brings the new name into the list while this edit is open.
    api.rolesGet.mockImplementation(() =>
      respond(200, { items: [{ ...role(EDITORS, 'Writers', 'explicit', 2) }, role(EVERYONE, 'everyone', 'implicit-all')], next: null }),
    );
    fireEvent.click(screen.getByRole('button', { name: m['admin.authorization.reload']() }));
    expect(await findRoleRow('Writers')).toBeInTheDocument();

    api.rolePut.mockImplementationOnce(() =>
      respond(200, { operationId: 'a'.repeat(24), outcome: 'applied', role: { ...role(EDITORS, 'Writers', 'explicit'), description: 'notes' } }),
    );
    fireEvent.change(screen.getByLabelText(m['admin.roles.field_description']()), { target: { value: 'notes' } });
    fireEvent.click(screen.getByRole('button', { name: m['admin.common.submit']() }));
    await waitFor(() => expect(api.rolePut).toHaveBeenCalledTimes(1));
    expect(api.rolePut.mock.calls[0][0]).toMatchObject({ param: { id: EDITORS }, json: { description: 'notes' } });
    expect((api.rolePut.mock.calls[0][0] as { json: Record<string, unknown> }).json).toEqual({ description: 'notes' });

    // After its own success the edit starts again from what the server stored: a rename now names that identity.
    // The create form above shares the label; the role's own field is the last one. Found through its label, not a
    // fixed document id: the field ids are generated per instance (RFC-0026 §13 C-1).
    const nameField = () => screen.getAllByLabelText(m['admin.roles.field_display_name']()).at(-1) as HTMLInputElement;
    await waitFor(() => expect(nameField()).toHaveValue('Writers'));
    fireEvent.change(nameField(), { target: { value: 'Authors' } });
    api.rolePut.mockImplementationOnce(() => respond(409, { error: { code: 'ROLE_NAME_STALE', message: 'stale', details: {} } }));
    fireEvent.click(screen.getByRole('button', { name: m['admin.common.submit']() }));
    await waitFor(() => expect(api.rolePut).toHaveBeenCalledTimes(2));
    expect((api.rolePut.mock.calls[1][0] as { json: Record<string, unknown> }).json).toEqual({ displayName: 'Authors', expectedNormalizedName: 'writers' });
  });

  it('E-1 の202・500・通信例外の要求はそれぞれ送信前から key を保持し、別要求の終端結果で置換・破棄されず、各自の状態確認が同じ key を再送する', async () => {
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));

    // A 202 for one add, then a different request refused outright: the refusal is shown, the pending add stays held.
    api.memberPost.mockImplementationOnce(() => respond(202, { operationId: 'o'.repeat(24), outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' }));
    await addViaDialog('Bob');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_pending']({ operationId: 'o'.repeat(24) })));
    const pendingKey = keyOf(api.memberPost.mock.calls[0]);

    api.rolePut.mockImplementationOnce(() => respond(409, { error: { code: 'AUTHORIZATION_OPERATION_IN_PROGRESS', message: 'in progress' } }));
    fireEvent.change(screen.getByLabelText(m['admin.roles.field_description']()), { target: { value: 'new' } });
    fireEvent.click(screen.getByRole('button', { name: m['admin.common.submit']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_blocked_by_pending']()));
    expect(within(status()).queryByRole('button', { name: m['admin.authorization.recheck']() })).not.toBeInTheDocument();
    const heldPending = screen.getByTestId('admin-held-operation');
    expect(heldPending).toHaveTextContent(m['admin.authorization.status_pending']({ operationId: 'o'.repeat(24) }));

    // A 500 and a request that never got a response are both kept, each under its own key.
    // A 500 is no stored refusal: it says nothing about the user, so the user list is not walked.
    api.memberPost.mockImplementationOnce(() => respond(500, { error: { code: 'INTERNAL_ERROR', message: 'boom' } }));
    api.usersGet.mockImplementation(() => respond(200, { users: [], pager: { next: null } }));
    await addViaDialog('Bob');
    await waitFor(() => expect(api.memberPost).toHaveBeenCalledTimes(2));
    const serverErrorKey = keyOf(api.memberPost.mock.calls[1]);
    await waitFor(() => expect(screen.getAllByTestId('admin-held-operation').length).toBeGreaterThan(0));
    expect(api.usersGet).not.toHaveBeenCalled();
    expect(screen.queryByTestId('user-recheck')).not.toBeInTheDocument();
    // The 500 is a refusal the dialog shows; the user stays selected and is sent again, and the lost answer closes the dialog.
    expect(await screen.findByTestId('member-add-error')).toBeInTheDocument();
    api.memberPost.mockImplementationOnce(() => Promise.reject(new TypeError('network down')));
    submitDialog();
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_unknown']()));
    const lostKey = keyOf(api.memberPost.mock.calls[2]);
    expect(new Set([pendingKey, serverErrorKey, lostKey]).size).toBe(3);
    expect(screen.getAllByTestId('admin-held-operation')).toHaveLength(2);

    // The unanswered request's own status check resends its key.
    api.memberPost.mockImplementationOnce(() => respond(202, { operationId: 'l'.repeat(24), outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' }));
    fireEvent.click(within(status()).getByRole('button', { name: m['admin.authorization.recheck']() }));
    await waitFor(() => expect(api.memberPost).toHaveBeenCalledTimes(4));
    expect(keyOf(api.memberPost.mock.calls[3])).toBe(lostKey);

    // The first pending add is still there, and its check resends the key it was sent under; its final answer lets it go.
    api.memberPost.mockImplementationOnce(() => respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', roleIds: [EDITORS], generation: 2 }));
    const firstHeld = screen
      .getAllByTestId('admin-held-operation')
      .find((node) => node.textContent?.includes(m['admin.authorization.status_pending']({ operationId: 'o'.repeat(24) }))) as HTMLElement;
    fireEvent.click(within(firstHeld).getByRole('button', { name: m['admin.authorization.recheck']() }));
    await waitFor(() => expect(api.memberPost).toHaveBeenCalledTimes(5));
    expect(keyOf(api.memberPost.mock.calls[4])).toBe(pendingKey);
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_succeeded']()));
    const remaining = screen.getAllByTestId('admin-held-operation');
    expect(remaining).toHaveLength(2);
    expect(remaining.map((node) => node.textContent).join(' ')).not.toContain('o'.repeat(24));
  });

  it('D-5 の User 欠損表示と所属削除操作、D-3 の remove を User 再確認の不在で止めない', async () => {
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    const list = await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    const goneRow = within(list).getByText(m['admin.roles.member_user_deleted']()).closest('li') as HTMLElement;
    expect(goneRow).toHaveTextContent(GONE_USER);

    // The removal of a member without a User: a replayed refusal, the lookup cannot find the User, and the removal is still offered.
    api.memberDelete.mockImplementationOnce(() => respond(409, { error: { code: 'ACTOR_GENERATION_STALE', message: 'stale' } }));
    api.usersGet.mockImplementation(() => respond(200, { users: [], pager: { next: null } }));
    fireEvent.click(within(goneRow).getByRole('button', { name: m['admin.roles.remove_member_named']({ name: GONE_USER }) }));
    await waitFor(() => expect(screen.getByTestId('user-recheck')).toHaveTextContent(m['admin.roles.user_recheck_missing']({ userId: GONE_USER })));
    expect(api.memberDelete.mock.calls[0][0]).toMatchObject({ param: { id: EDITORS, userId: GONE_USER } });
    const button = within(goneRow).getByRole('button', { name: m['admin.roles.remove_member_named']({ name: GONE_USER }) });
    expect(button).not.toBeDisabled();

    // Removing it again, under a new key, goes through.
    api.memberDelete.mockImplementationOnce(() => respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', roleIds: [], generation: 3 }));
    fireEvent.click(button);
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_succeeded']()));
    expect(keyOf(api.memberDelete.mock.calls[1])).not.toBe(keyOf(api.memberDelete.mock.calls[0]));
  });

  it('E-1 の状態確認で DESTRUCTIVE_CONFIRMATION_REQUIRED の code-only replay を受けると、その Role を開き members / usage を再読込し、新 key の未確認 remove で確認内容を取り直してダイアログを出し、さらに新 key で確認を送る', async () => {
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    const list = await screen.findByRole('list', { name: m['admin.roles.members_heading']() });

    // The first removal gets no answer: its key is held for a status check.
    api.memberDelete.mockImplementationOnce(() => Promise.reject(new TypeError('network down')));
    fireEvent.click(within(list).getByRole('button', { name: m['admin.roles.remove_member_named']({ name: 'Alice (@alice)' }) }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_unknown']()));
    const heldKey = keyOf(api.memberDelete.mock.calls[0]);

    // Another Role is open when the status check is made.
    fireEvent.click(roleRow('everyone'));
    await screen.findByText(levelLabel('manage'));

    // The check replays the stored refusal (code only). The page opens the Role, re-reads its members and usage, and asks again
    // unconfirmed under a new key to learn what the removal would lose now.
    const membersBefore = api.membersGet.mock.calls.filter((call) => (call[0] as { param: { id: string } }).param.id === EDITORS).length;
    const usageBefore = api.usageGet.mock.calls.filter((call) => (call[0] as { param: { id: string } }).param.id === EDITORS).length;
    api.memberDelete
      .mockImplementationOnce(() => respond(409, { error: { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', message: 'confirm' } }))
      .mockImplementationOnce(() =>
        respond(409, {
          error: {
            code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED',
            message: 'confirm',
            details: { digest: 'd'.repeat(64), policies: [{ policyId: '2'.repeat(24), anchorPageId: '4'.repeat(24) }] },
          },
        }),
      )
      .mockImplementationOnce(() => respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', roleIds: [], generation: 3 }));
    fireEvent.click(within(status()).getByRole('button', { name: m['admin.authorization.recheck']() }));
    const dialog = await screen.findByRole('alertdialog', { name: m['admin.roles.confirm_remove_heading']() });
    expect(dialog).toHaveTextContent('2'.repeat(24));
    expect(keyOf(api.memberDelete.mock.calls[1])).toBe(heldKey);
    expect(api.memberDelete.mock.calls[2][0]).toMatchObject({ param: { id: EDITORS, userId: USER }, json: {} });
    const onEditors = (fn: typeof api.membersGet) => fn.mock.calls.filter((call) => (call[0] as { param: { id: string } }).param.id === EDITORS).length;
    expect(onEditors(api.membersGet)).toBeGreaterThan(membersBefore);
    expect(onEditors(api.usageGet)).toBeGreaterThan(usageBefore);
    expect(api.usersGet).not.toHaveBeenCalled();

    // The confirmation the administrator saw goes out under yet another key.
    fireEvent.click(within(dialog).getByRole('button', { name: m['admin.roles.confirm_remove']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_succeeded']()));
    expect(api.memberDelete.mock.calls[3][0]).toMatchObject({ json: { confirmDestructive: true, confirmationDigest: 'd'.repeat(64) } });
    expect(new Set([heldKey, keyOf(api.memberDelete.mock.calls[2]), keyOf(api.memberDelete.mock.calls[3])]).size).toBe(3);
  });

  it('E-1 の状態確認で code-only replay を受けたとき、要求の Role が Role 一覧の現在ページに無くても、その Role を開いて取り直した確認ダイアログを出し、確認を送れる', async () => {
    api.rolesGet.mockImplementation(({ query }: { query: { after?: string } }) =>
      respond(
        200,
        query.after === 'page-2'
          ? { items: [role(EVERYONE, 'everyone', 'implicit-all')], next: null }
          : { items: [role(EDITORS, 'Editors', 'explicit', 2)], next: 'page-2' },
      ),
    );
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    const list = await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    api.memberDelete.mockImplementationOnce(() => Promise.reject(new TypeError('network down')));
    fireEvent.click(within(list).getByRole('button', { name: m['admin.roles.remove_member_named']({ name: 'Alice (@alice)' }) }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_unknown']()));
    const heldKey = keyOf(api.memberDelete.mock.calls[0]);

    // The administrator walks to another page of the Role list, where the removal's Role is not listed, and opens a Role there.
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.next_page']() }));
    fireEvent.click(await findRoleRow('everyone'));
    await screen.findByText(levelLabel('manage'));
    expect(screen.queryByRole('button', { name: /^Editors/ })).not.toBeInTheDocument();

    api.memberDelete
      .mockImplementationOnce(() => respond(409, { error: { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', message: 'confirm' } }))
      .mockImplementationOnce(() =>
        respond(409, {
          error: {
            code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED',
            message: 'confirm',
            details: { digest: 'd'.repeat(64), policies: [{ policyId: '2'.repeat(24), anchorPageId: '4'.repeat(24) }] },
          },
        }),
      )
      .mockImplementationOnce(() => respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', roleIds: [], generation: 3 }));
    fireEvent.click(within(status()).getByRole('button', { name: m['admin.authorization.recheck']() }));
    const dialog = await screen.findByRole('alertdialog', { name: m['admin.roles.confirm_remove_heading']() });
    expect(dialog).toHaveTextContent('2'.repeat(24));
    expect(keyOf(api.memberDelete.mock.calls[1])).toBe(heldKey);
    expect(screen.getByText('Editors')).toBeInTheDocument();

    fireEvent.click(within(dialog).getByRole('button', { name: m['admin.roles.confirm_remove']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_succeeded']()));
    expect(api.memberDelete.mock.calls[3][0]).toMatchObject({
      param: { id: EDITORS, userId: USER },
      json: { confirmDestructive: true, confirmationDigest: 'd'.repeat(64) },
    });
  });

  it('開いた Role は Role 一覧の頁を移っても閉じず、その Role の削除が成功すると閉じる', async () => {
    api.rolesGet.mockImplementation(({ query }: { query: { after?: string } }) =>
      respond(
        200,
        query.after === 'page-2'
          ? { items: [role(EVERYONE, 'everyone', 'implicit-all')], next: null }
          : { items: [role(EDITORS, 'Editors', 'explicit', 2)], next: 'page-2' },
      ),
    );
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.next_page']() }));
    await findRoleRow('everyone');
    expect(screen.getByRole('list', { name: m['admin.roles.members_heading']() })).toBeInTheDocument();

    api.roleDelete.mockImplementationOnce(() => respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', roleIds: [EDITORS], generation: 4 }));
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.delete']() }));
    fireEvent.click(await screen.findByRole('button', { name: m['admin.roles.delete_dialog_confirm']() }));
    await waitFor(() => expect(screen.queryByRole('list', { name: m['admin.roles.members_heading']() })).not.toBeInTheDocument());
    expect(api.roleDelete.mock.calls[0][0]).toMatchObject({ param: { id: EDITORS } });
  });

  it('ロールの削除はボタンだけでは実行せず、確認のダイアログで削除を選んだときだけ実行する', async () => {
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    await screen.findByRole('list', { name: m['admin.roles.members_heading']() });

    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.delete']() }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(m['admin.roles.delete_dialog_title']({ name: 'Editors' }))).toBeInTheDocument();
    expect(api.roleDelete).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: m['common.cancel']() }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
    expect(api.roleDelete).not.toHaveBeenCalled();

    api.roleDelete.mockImplementationOnce(() => respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', roleIds: [EDITORS], generation: 4 }));
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.delete']() }));
    fireEvent.click(await screen.findByRole('button', { name: m['admin.roles.delete_dialog_confirm']() }));
    await waitFor(() => expect(api.roleDelete).toHaveBeenCalledTimes(1));
  });

  it('所属削除の応答を失ったあとその Role を削除すると、保持中の所属削除の要求と開き直し先から外れ、削除済みの Role は再表示されない', async () => {
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    const list = await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    api.memberDelete.mockImplementationOnce(() => Promise.reject(new TypeError('network down')));
    fireEvent.click(within(list).getByRole('button', { name: m['admin.roles.remove_member_named']({ name: 'Alice (@alice)' }) }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_unknown']()));

    api.roleDelete.mockImplementationOnce(() => respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', roleIds: [EDITORS], generation: 4 }));
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.delete']() }));
    fireEvent.click(await screen.findByRole('button', { name: m['admin.roles.delete_dialog_confirm']() }));
    await waitFor(() => expect(screen.queryByRole('list', { name: m['admin.roles.members_heading']() })).not.toBeInTheDocument());

    // The held removal belonged to the deleted Role: no status check is left that could bring the Role back.
    expect(screen.queryByRole('button', { name: m['admin.authorization.recheck']() })).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-held-operation')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(m['admin.roles.member_filter_label']())).not.toBeInTheDocument();
  });

  it('所属の追加・削除の初回応答を待つ間に別頁の Role に切り替えても、応答が来た要求の Role を開いて確認ダイアログや User 再確認を表示する', async () => {
    api.rolesGet.mockImplementation(({ query }: { query: { after?: string } }) =>
      respond(
        200,
        query.after === 'page-2'
          ? { items: [role(EVERYONE, 'everyone', 'implicit-all')], next: null }
          : { items: [role(EDITORS, 'Editors', 'explicit', 2)], next: 'page-2' },
      ),
    );
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    const list = await screen.findByRole('list', { name: m['admin.roles.members_heading']() });

    let answerRemoval: (value: unknown) => void = () => {};
    api.memberDelete.mockImplementationOnce(() => new Promise((resolve) => (answerRemoval = resolve)));
    fireEvent.click(within(list).getByRole('button', { name: m['admin.roles.remove_member_named']({ name: 'Alice (@alice)' }) }));
    await waitFor(() => expect(api.memberDelete).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.next_page']() }));
    fireEvent.click(await findRoleRow('everyone'));
    await screen.findByText(levelLabel('manage'));

    answerRemoval({
      status: 409,
      json: async () => ({
        error: {
          code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED',
          message: 'confirm',
          details: { digest: 'd'.repeat(64), policies: [{ policyId: '2'.repeat(24), anchorPageId: '4'.repeat(24) }] },
        },
      }),
    });
    const dialog = await screen.findByRole('alertdialog', { name: m['admin.roles.confirm_remove_heading']() });
    expect(dialog).toHaveTextContent('2'.repeat(24));
    fireEvent.click(within(dialog).getByRole('button', { name: m['common.cancel']() }));

    // The same for an add whose answer was lost: the dialog closes, another Role is opened, and the status check's
    // refusal leads to the user check on the add's Role.
    api.memberPost.mockImplementationOnce(() => Promise.reject(new TypeError('network down')));
    await addViaDialog('Bob');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    fireEvent.click(roleRow('everyone'));
    await waitFor(() => expect(screen.queryByRole('button', { name: m['admin.roles.add_member']() })).not.toBeInTheDocument());

    api.memberPost.mockImplementationOnce(() => respond(409, { error: { code: 'NOT_FOUND', message: 'Not found' } }));
    api.usersGet.mockImplementationOnce(() => respond(200, { users: [], pager: { next: null } }));
    fireEvent.click(within(status()).getByRole('button', { name: m['admin.authorization.recheck']() }));
    expect(await screen.findByTestId('user-recheck')).toHaveTextContent(m['admin.roles.user_recheck_missing']({ userId: NEW_USER }));
  });

  it('E-1 の User 再確認で GET /admin/users が失敗しても例外を漏らさず、確認できなかったことを表示する', async () => {
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    api.memberPost.mockImplementationOnce(() => respond(409, { error: { code: 'NOT_FOUND', message: 'Not found' } }));
    api.usersGet.mockImplementationOnce(() => Promise.reject(new TypeError('network down')));
    await addViaDialog('Bob');
    expect(await screen.findByTestId('user-recheck')).toHaveTextContent(m['admin.roles.user_recheck_failed']({ userId: NEW_USER }));

    // A later page failing to load is the same: shown, not thrown.
    api.memberPost.mockImplementationOnce(() => respond(409, { error: { code: 'NOT_FOUND', message: 'Not found' } }));
    api.usersGet
      .mockImplementationOnce(() => respond(200, { users: [], pager: { next: 2 } }))
      .mockImplementationOnce(() => respond(500, { error: { code: 'INTERNAL_ERROR', message: 'boom' } }));
    submitDialog();
    await waitFor(() => expect(api.usersGet).toHaveBeenCalledTimes(3));
    expect(screen.getByTestId('user-recheck')).toHaveTextContent(m['admin.roles.user_recheck_failed']({ userId: NEW_USER }));
  });

  it('ロール一覧は行全体が開くボタンで、矢印とメンバー数を持ち、開いている行を選択中として示す', async () => {
    renderPage();
    const editors = await findRoleRow('Editors');
    expect(editors.tagName).toBe('BUTTON');
    expect(editors).toHaveAttribute('type', 'button');
    expect(editors).toHaveTextContent(m['admin.roles.member_count']({ count: 2 }));
    expect(editors.querySelector('svg')).not.toBeNull();
    expect(roleRow('everyone')).toHaveTextContent(m['admin.roles.everyone_members']());
    expect(editors).not.toHaveAttribute('aria-current');

    // Reachable from the keyboard as a native button, and opening it marks it as the selected row.
    editors.focus();
    expect(document.activeElement).toBe(editors);
    fireEvent.click(editors);
    await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    expect(roleRow('Editors')).toHaveAttribute('aria-current', 'true');
    expect(roleRow('everyone')).not.toHaveAttribute('aria-current');
  });

  it('メンバー一覧は名前と @ユーザー名で示し、ID は解決できないユーザーにだけ出す', async () => {
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    const list = await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    const alice = within(list).getByText('Alice').closest('li') as HTMLElement;
    expect(alice).toHaveTextContent('@alice');
    expect(alice).not.toHaveTextContent(USER);
    expect(within(alice).getByRole('button', { name: m['admin.roles.remove_member_named']({ name: 'Alice (@alice)' }) })).toBeInTheDocument();
    const gone = within(list).getByText(m['admin.roles.member_user_deleted']()).closest('li') as HTMLElement;
    expect(gone).toHaveTextContent(GONE_USER);
  });

  it('メンバー一覧は名前とユーザー名で絞り込め、該当なしでは追加ダイアログへのリンクを出し、メンバーがいなければ空の表示にする', async () => {
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    const list = await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    const filter = screen.getByLabelText(m['admin.roles.member_filter_label']());

    // Case-insensitive, on the username as well as the name.
    fireEvent.change(filter, { target: { value: 'ALI' } });
    expect(within(list).getByText('Alice')).toBeInTheDocument();
    expect(within(list).queryByText(m['admin.roles.member_user_deleted']())).not.toBeInTheDocument();
    fireEvent.change(filter, { target: { value: '@nobody' } });
    expect(screen.getByTestId('members-no-match')).toHaveTextContent(m['admin.roles.members_no_match']());
    expect(screen.queryByRole('list', { name: m['admin.roles.members_heading']() })).not.toBeInTheDocument();

    // The clear button empties the field and brings every member back.
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.member_filter_clear']() }));
    expect(filter).toHaveValue('');
    expect(screen.getByRole('list', { name: m['admin.roles.members_heading']() })).toHaveTextContent(GONE_USER);

    // The link of the no-match state opens the add dialog.
    fireEvent.change(filter, { target: { value: 'zzz' } });
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.members_no_match_add']() }));
    expect(await screen.findByRole('dialog')).toHaveTextContent(m['admin.roles.add_dialog_lead']({ max: 30, name: 'Editors' }));
  });

  it('メンバーのいないロールは空の表示にする', async () => {
    api.membersGet.mockImplementation(() => respond(200, { items: [], next: null }));
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    expect(await screen.findByText(m['admin.roles.members_empty']())).toBeInTheDocument();
    expect(screen.queryByTestId('members-no-match')).not.toBeInTheDocument();
  });

  it('各メンバーの丸い × ボタンはそのメンバーを外す', async () => {
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    api.memberDelete.mockImplementationOnce(() => respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', roleIds: [], generation: 3 }));
    fireEvent.click(removeButton('Alice (@alice)'));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_succeeded']()));
    expect(api.memberDelete.mock.calls[0][0]).toMatchObject({ param: { id: EDITORS, userId: USER } });
  });

  it('追加ダイアログは有効なユーザーを全頁読み込み、メンバーでない人だけをチェックボックス付きで並べ、検索欄で絞り込む', async () => {
    api.candidatesGet.mockImplementation(({ query }: { query: { page: string } }) =>
      query.page === '1'
        ? candidatePage([listedUser(USER, 'Alice', 'alice'), listedUser(NEW_USER, 'Bob', 'bob')], 3, 2)
        : candidatePage([listedUser(THIRD_USER, 'Carol', 'carol')], 3),
    );
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    const dialog = await openAddDialog();
    expect(dialog).toHaveTextContent(m['admin.roles.add_dialog_lead']({ max: 30, name: 'Editors' }));
    await within(dialog).findByRole('checkbox', { name: /Carol/ });
    expect(within(dialog).getAllByRole('checkbox')).toHaveLength(2);
    expect(within(dialog).queryByRole('checkbox', { name: /Alice/ })).not.toBeInTheDocument();
    expect(api.candidatesGet.mock.calls.map((call) => (call[0] as { query: Record<string, string> }).query)).toEqual([
      { q: undefined, status: '2', page: '1', limit: '100' },
      { q: undefined, status: '2', page: '2', limit: '100' },
    ]);
    // Nothing is selected yet, so nothing can be added.
    expect(within(dialog).getByRole('button', { name: m['admin.roles.add_dialog_submit']() })).toBeDisabled();

    // Typing filters the loaded list on name, username and email without asking the server again.
    fireEvent.change(within(dialog).getByLabelText(m['admin.roles.add_dialog_search_label']()), { target: { value: 'CAROL@' } });
    expect(within(dialog).getAllByRole('checkbox')).toHaveLength(1);
    expect(within(dialog).getByRole('checkbox', { name: /Carol/ })).toBeInTheDocument();
    expect(api.candidatesGet).toHaveBeenCalledTimes(2);
  });

  it('選んだユーザーは検索欄にチップで出て、行のクリックとチップの × で選択を切り替えられる', async () => {
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    const dialog = await openAddDialog();
    const bob = await within(dialog).findByRole('checkbox', { name: /Bob/ });
    // Clicking anywhere on the row toggles it.
    fireEvent.click(within(dialog).getByText('bob@example.com'));
    expect(bob).toBeChecked();
    const chip = within(dialog).getByTestId('selected-chip');
    expect(chip).toHaveTextContent('Bob');
    expect(within(dialog).getByRole('button', { name: m['admin.roles.add_dialog_submit']() })).toBeEnabled();

    fireEvent.click(within(chip).getByRole('button', { name: m['admin.roles.add_dialog_unselect']({ name: 'Bob (@bob)' }) }));
    expect(within(dialog).queryByTestId('selected-chip')).not.toBeInTheDocument();
    expect(bob).not.toBeChecked();
    expect(within(dialog).getByRole('button', { name: m['admin.roles.add_dialog_submit']() })).toBeDisabled();
  });

  it('選べるのは 30 人までで、上限に達すると未選択の行を無効にして理由を出す', async () => {
    const many = Array.from({ length: 35 }, (_, i) => listedUser(String(i).padStart(24, 'a'), `Person ${i}`, `person${i}`));
    api.candidatesGet.mockImplementation(() => candidatePage(many, many.length));
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    const dialog = await openAddDialog();
    await within(dialog).findAllByRole('checkbox');
    const boxes = within(dialog).getAllByRole('checkbox');
    expect(boxes).toHaveLength(35);
    for (const box of boxes.slice(0, 30)) fireEvent.click(box);
    expect(within(dialog).getAllByTestId('selected-chip')).toHaveLength(30);
    expect(within(dialog).getByTestId('selection-limit')).toHaveTextContent(m['admin.roles.add_dialog_limit_reached']({ max: 30 }));
    for (const box of boxes.slice(30)) expect(box).toBeDisabled();
    expect(boxes[0]).toBeEnabled();

    // Deselecting one frees a place again.
    fireEvent.click(boxes[0]);
    expect(within(dialog).queryByTestId('selection-limit')).not.toBeInTheDocument();
    expect(boxes[34]).toBeEnabled();
  });

  it('有効なユーザーが 200 人を超える wiki では、検索するまで誰も並べず、入力を待ってサーバーで検索する', async () => {
    api.candidatesGet.mockImplementation(({ query }: { query: { q?: string } }) =>
      query.q === undefined ? candidatePage([listedUser(USER, 'Alice', 'alice')], 201, 2) : candidatePage([listedUser(NEW_USER, 'Bob', 'bob')], 1),
    );
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    const dialog = await openAddDialog();
    expect(await within(dialog).findByText(m['admin.roles.add_dialog_search_prompt']())).toBeInTheDocument();
    expect(within(dialog).queryAllByRole('checkbox')).toHaveLength(0);
    // The first page told the total: no further page is read.
    expect(api.candidatesGet).toHaveBeenCalledTimes(1);

    const field = within(dialog).getByLabelText(m['admin.roles.add_dialog_search_label']());
    fireEvent.change(field, { target: { value: 'b' } });
    fireEvent.change(field, { target: { value: 'bo' } });
    expect(await within(dialog).findByRole('checkbox', { name: /Bob/ })).toBeInTheDocument();
    expect(api.candidatesGet).toHaveBeenCalledTimes(2);
    expect(api.candidatesGet.mock.calls[1][0]).toMatchObject({ query: { q: 'bo', status: '2' } });
  });

  it('全員の追加に成功するとダイアログを閉じてメンバー一覧を読み直す', async () => {
    api.candidatesGet.mockImplementation(() => candidatePage([listedUser(NEW_USER, 'Bob', 'bob'), listedUser(THIRD_USER, 'Carol', 'carol')], 2));
    api.memberPost.mockImplementation(() => respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', roleIds: [EDITORS], generation: 2 }));
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    const membersBefore = api.membersGet.mock.calls.length;
    await addViaDialog('Bob', 'Carol');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
    expect(api.memberPost.mock.calls.map((call) => (call[0] as { json: { userId: string } }).json.userId)).toEqual([NEW_USER, THIRD_USER]);
    expect(new Set(api.memberPost.mock.calls.map(keyOf)).size).toBe(2);
    await waitFor(() => expect(api.membersGet.mock.calls.length).toBeGreaterThan(membersBefore));
  });

  it('一部の追加が拒否されると、成功分を読み直し、ダイアログを開いたまま拒否されたユーザーだけを選択に残して理由を出す', async () => {
    api.candidatesGet.mockImplementation(() => candidatePage([listedUser(NEW_USER, 'Bob', 'bob'), listedUser(THIRD_USER, 'Carol', 'carol')], 2));
    api.memberPost.mockImplementation(({ json }: { json: { userId: string } }) =>
      json.userId === NEW_USER
        ? respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', roleIds: [EDITORS], generation: 2 })
        : respond(409, { error: { code: 'ROLE_LIMIT_EXCEEDED', message: 'limit', details: {} } }),
    );
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    const membersBefore = api.membersGet.mock.calls.length;
    const dialog = await addViaDialog('Bob', 'Carol');
    const error = await within(dialog).findByTestId('member-add-error');
    expect(error).toHaveTextContent(m['admin.roles.add_dialog_failed_lead']({ count: 1 }));
    expect(error).toHaveTextContent('Carol');
    expect(error).toHaveTextContent(m['admin.roles.add_error_user_role_limit']());
    expect(error).not.toHaveTextContent('Bob');
    const chips = within(dialog).getAllByTestId('selected-chip');
    expect(chips).toHaveLength(1);
    expect(chips[0]).toHaveTextContent('Carol');
    await waitFor(() => expect(api.membersGet.mock.calls.length).toBeGreaterThan(membersBefore));
  });

  it('すでにメンバーだったユーザーは失敗に数えず選択から外し、ほかの拒否でダイアログが開いたままならそう示す', async () => {
    api.candidatesGet.mockImplementation(() => candidatePage([listedUser(NEW_USER, 'Bob', 'bob'), listedUser(THIRD_USER, 'Carol', 'carol')], 2));
    api.memberPost.mockImplementation(({ json }: { json: { userId: string } }) =>
      json.userId === NEW_USER
        ? respond(409, { error: { code: 'ALREADY_A_MEMBER', message: 'member', details: {} } })
        : respond(409, { error: { code: 'ROLE_LIMIT_EXCEEDED', message: 'limit', details: {} } }),
    );
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    const dialog = await addViaDialog('Bob', 'Carol');
    const error = await within(dialog).findByTestId('member-add-error');
    expect(error).toHaveTextContent(m['admin.roles.add_dialog_failed_lead']({ count: 1 }));
    expect(error).not.toHaveTextContent('Bob');
    const already = within(dialog).getByTestId('member-add-already');
    expect(already).toHaveTextContent('Bob');
    expect(already).toHaveTextContent(m['admin.roles.add_dialog_already_member']());
    const chips = within(dialog).getAllByTestId('selected-chip');
    expect(chips).toHaveLength(1);
    expect(chips[0]).toHaveTextContent('Carol');
  });

  it('すでにメンバーだったユーザーだけならダイアログを閉じる', async () => {
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    api.memberPost.mockImplementationOnce(() => respond(409, { error: { code: 'ALREADY_A_MEMBER', message: 'member', details: {} } }));
    await addViaDialog('Bob');
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('追加の送信中はチップの × も行のチェックボックスも押せない', async () => {
    let answer: (value: unknown) => void = () => {};
    api.memberPost.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    const dialog = await addViaDialog('Bob');
    await waitFor(() => expect(api.memberPost).toHaveBeenCalledTimes(1));
    const chip = within(dialog).getByTestId('selected-chip');
    expect(within(chip).getByRole('button', { name: m['admin.roles.add_dialog_unselect']({ name: 'Bob (@bob)' }) })).toBeDisabled();
    expect(within(dialog).getByRole('checkbox', { name: /Bob/ })).toBeDisabled();
    await act(async () => answer(await respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', roleIds: [EDITORS], generation: 2 })));
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument());
  });

  it('メンバーが複数ページあるときだけ、絞り込みがこのページに表示中のメンバーに限られると示す', async () => {
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    expect(screen.queryByText(m['admin.roles.member_filter_page_only']())).not.toBeInTheDocument();
    cleanup();

    api.membersGet.mockImplementation(() =>
      respond(200, { items: [{ userId: USER, actorGeneration: 1, user: { _id: USER, username: 'alice', name: 'Alice', status: 2 } }], next: 'cursor' }),
    );
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    expect(screen.getByText(m['admin.roles.member_filter_page_only']())).toBeInTheDocument();
  });

  it.each([
    [400, 'VALIDATION_ERROR', () => m['admin.roles.add_error_invalid_user']()],
    [404, 'NOT_FOUND', () => m['admin.roles.add_error_not_found']()],
    [409, 'ROLE_INACTIVE', () => m['admin.roles.add_error_role_inactive']()],
    [409, 'ROLE_IMPLICIT', () => m['admin.roles.add_error_role_implicit']()],
    [409, 'ROLE_LIMIT_EXCEEDED', () => m['admin.roles.add_error_user_role_limit']()],
    [409, 'ACTOR_GENERATION_STALE', () => m['admin.roles.add_error_user_changed']()],
    [409, 'AUTHORIZATION_OPERATION_IN_PROGRESS', () => m['admin.roles.add_error_in_progress']()],
  ])('追加の失敗 %i %s はダイアログにその理由を出し、そのユーザーを選んだままにする', async (statusCode, code, message) => {
    api.usersGet.mockImplementation(() => respond(200, { users: [], pager: { next: null } }));
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    api.memberPost.mockImplementationOnce(() => respond(statusCode, { error: { code, message: 'refused', details: {} } }));
    const dialog = await addViaDialog('Bob');
    expect(await within(dialog).findByTestId('member-add-error')).toHaveTextContent(message());
    expect(within(dialog).getByRole('checkbox', { name: /Bob/ })).toBeChecked();
  });

  it('コード単体の再送拒否でもダイアログに理由とユーザーの再確認を出し、未知のコードは一般的な文言にする', async () => {
    api.usersGet.mockImplementation(() => respond(200, { users: [], pager: { next: null } }));
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    api.memberPost.mockImplementationOnce(() => respond(409, { error: { code: 'NOT_FOUND', message: 'Not found' } }));
    const dialog = await addViaDialog('Bob');
    const error = await within(dialog).findByTestId('member-add-error');
    expect(error).toHaveTextContent(m['admin.roles.add_error_not_found']());
    await waitFor(() => expect(error).toHaveTextContent(m['admin.roles.user_recheck_missing']({ userId: NEW_USER })));
    api.memberPost.mockImplementationOnce(() => respond(409, { error: { code: 'IDEMPOTENCY_KEY_CONFLICT', message: 'conflict' } }));
    submitDialog();
    await waitFor(() => expect(within(dialog).getByTestId('member-add-error')).toHaveTextContent(m['errors.idempotency_key_conflict']()));
  });
});
