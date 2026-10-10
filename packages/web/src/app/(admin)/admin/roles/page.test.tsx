import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  userSearch: vi.fn(),
}));

vi.mock('@/lib/api-client', () => ({
  apiClient: {
    admin: {
      // A text search is the member picker; an unfiltered read is the user check after a refusal.
      users: { $get: (args: { query: { q?: string } }) => (args.query.q !== undefined ? api.userSearch(args) : api.usersGet(args)) },
      roles: {
        $get: api.rolesGet,
        $post: api.rolePost,
        ':id': {
          $put: api.rolePut,
          $delete: api.roleDelete,
          members: { $get: api.membersGet, $post: api.memberPost, ':userId': { $delete: api.memberDelete } },
          usage: { $get: api.usageGet },
        },
      },
    },
  },
}));

import { m } from '@paraglide/messages.js';
import { levelLabel } from '@/lib/page-access-labels';
import AdminRolesPage from './page';

const respond = (status: number, body: unknown) => Promise.resolve({ status, json: async () => body });
const EDITORS = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const EVERYONE = 'eeeeeeeeeeeeeeeeeeeeeeee';
const USER = 'cccccccccccccccccccccccc';
const GONE_USER = 'dddddddddddddddddddddddd';
const NEW_USER = '999999999999999999999999';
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
});
const role = (id: string, displayName: string, membership: 'explicit' | 'implicit-all', memberCount = 0) => ({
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
const searchField = () => screen.getByLabelText(m['user_picker.search_label']());

/** Search for a user by text and pick them from the results. */
const chooseUser = async (text = 'bob', email = 'bob@example.com') => {
  fireEvent.change(await screen.findByLabelText(m['user_picker.search_label']()), { target: { value: text } });
  const results = await screen.findByRole('listbox', { name: m['user_picker.results']() });
  fireEvent.click(within(results).getByRole('option', { name: new RegExp(email.replace('.', '\\.')) }));
  await screen.findByTestId('user-picker-chosen');
};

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
  api.userSearch.mockImplementation(() =>
    respond(200, { users: [listedUser(USER, 'Alice', 'alice'), listedUser(NEW_USER, 'Bob', 'bob')], pager: { next: null } }),
  );
});

afterEach(() => {
  cleanup();
});

describe('AdminRolesPage', () => {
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
    await chooseUser();
    const membersBefore = api.membersGet.mock.calls.length;
    const usageBefore = api.usageGet.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.add_member']() }));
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
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.add_member']() }));
    await waitFor(() => expect(screen.getByTestId('user-recheck')).toHaveTextContent(m['admin.roles.user_recheck_missing']({ userId: NEW_USER })));

    // A 202 is shown as applied-but-waiting, and the status check resends the very same key.
    api.memberPost.mockImplementation(() => respond(202, { operationId: 'o'.repeat(24), outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' }));
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.add_member']() }));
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
    await chooseUser();

    // A 202 for one add, then a different request refused outright: the refusal is shown, the pending add stays held.
    api.memberPost.mockImplementationOnce(() => respond(202, { operationId: 'o'.repeat(24), outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' }));
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.add_member']() }));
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
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.add_member']() }));
    await waitFor(() => expect(api.memberPost).toHaveBeenCalledTimes(2));
    const serverErrorKey = keyOf(api.memberPost.mock.calls[1]);
    await waitFor(() => expect(screen.getAllByTestId('admin-held-operation').length).toBeGreaterThan(0));
    expect(api.usersGet).not.toHaveBeenCalled();
    expect(screen.queryByTestId('user-recheck')).not.toBeInTheDocument();
    api.memberPost.mockImplementationOnce(() => Promise.reject(new TypeError('network down')));
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.add_member']() }));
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
    fireEvent.click(within(goneRow).getByRole('button', { name: m['admin.roles.remove_member']() }));
    await waitFor(() => expect(screen.getByTestId('user-recheck')).toHaveTextContent(m['admin.roles.user_recheck_missing']({ userId: GONE_USER })));
    expect(api.memberDelete.mock.calls[0][0]).toMatchObject({ param: { id: EDITORS, userId: GONE_USER } });
    const button = within(goneRow).getByRole('button', { name: m['admin.roles.remove_member']() });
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
    fireEvent.click(within(within(list).getByText(/Alice/).closest('li') as HTMLElement).getByRole('button', { name: m['admin.roles.remove_member']() }));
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
    fireEvent.click(within(within(list).getByText(/Alice/).closest('li') as HTMLElement).getByRole('button', { name: m['admin.roles.remove_member']() }));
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
    await waitFor(() => expect(screen.queryByRole('list', { name: m['admin.roles.members_heading']() })).not.toBeInTheDocument());
    expect(api.roleDelete.mock.calls[0][0]).toMatchObject({ param: { id: EDITORS } });
  });

  it('所属削除の応答を失ったあとその Role を削除すると、保持中の所属削除の要求と開き直し先から外れ、削除済みの Role は再表示されない', async () => {
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    const list = await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    api.memberDelete.mockImplementationOnce(() => Promise.reject(new TypeError('network down')));
    fireEvent.click(within(within(list).getByText(/Alice/).closest('li') as HTMLElement).getByRole('button', { name: m['admin.roles.remove_member']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_unknown']()));

    api.roleDelete.mockImplementationOnce(() => respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', roleIds: [EDITORS], generation: 4 }));
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.delete']() }));
    await waitFor(() => expect(screen.queryByRole('list', { name: m['admin.roles.members_heading']() })).not.toBeInTheDocument());

    // The held removal belonged to the deleted Role: no status check is left that could bring the Role back.
    expect(screen.queryByRole('button', { name: m['admin.authorization.recheck']() })).not.toBeInTheDocument();
    expect(screen.queryByTestId('admin-held-operation')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(m['user_picker.search_label']())).not.toBeInTheDocument();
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
    fireEvent.click(within(within(list).getByText(/Alice/).closest('li') as HTMLElement).getByRole('button', { name: m['admin.roles.remove_member']() }));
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

    // The same for an add whose refusal leads to the user check.
    let answerAdd: (value: unknown) => void = () => {};
    api.memberPost.mockImplementationOnce(() => new Promise((resolve) => (answerAdd = resolve)));
    api.usersGet.mockImplementationOnce(() => respond(200, { users: [], pager: { next: null } }));
    await chooseUser();
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.add_member']() }));
    await waitFor(() => expect(api.memberPost).toHaveBeenCalledTimes(1));
    fireEvent.click(roleRow('everyone'));
    await waitFor(() => expect(screen.queryByTestId('user-picker-chosen')).not.toBeInTheDocument());

    answerAdd({ status: 409, json: async () => ({ error: { code: 'NOT_FOUND', message: 'Not found' } }) });
    expect(await screen.findByTestId('user-recheck')).toHaveTextContent(m['admin.roles.user_recheck_missing']({ userId: NEW_USER }));
  });

  it('E-1 の User 再確認で GET /admin/users が失敗しても例外を漏らさず、確認できなかったことを表示する', async () => {
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    await chooseUser();
    api.memberPost.mockImplementationOnce(() => respond(409, { error: { code: 'NOT_FOUND', message: 'Not found' } }));
    api.usersGet.mockImplementationOnce(() => Promise.reject(new TypeError('network down')));
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.add_member']() }));
    expect(await screen.findByTestId('user-recheck')).toHaveTextContent(m['admin.roles.user_recheck_failed']({ userId: NEW_USER }));

    // A later page failing to load is the same: shown, not thrown.
    api.memberPost.mockImplementationOnce(() => respond(409, { error: { code: 'NOT_FOUND', message: 'Not found' } }));
    api.usersGet
      .mockImplementationOnce(() => respond(200, { users: [], pager: { next: 2 } }))
      .mockImplementationOnce(() => respond(500, { error: { code: 'INTERNAL_ERROR', message: 'boom' } }));
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.add_member']() }));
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
    const gone = within(list).getByText(m['admin.roles.member_user_deleted']()).closest('li') as HTMLElement;
    expect(gone).toHaveTextContent(GONE_USER);
  });

  it('メンバー追加はユーザーを検索して選ぶ。入力を待ってから検索し、結果・該当なし・失敗を示し、既存メンバーは選べない', async () => {
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    // Nothing chosen yet: the add button waits for a pick, and an empty field searches nothing.
    expect(screen.getByRole('button', { name: m['admin.roles.add_member']() })).toBeDisabled();
    expect(api.userSearch).not.toHaveBeenCalled();

    // Typing is debounced: one search for the settled text, sent as the admin list's `q`.
    fireEvent.change(searchField(), { target: { value: 'b' } });
    fireEvent.change(searchField(), { target: { value: 'bo' } });
    fireEvent.change(searchField(), { target: { value: 'bob' } });
    const results = await screen.findByRole('listbox', { name: m['user_picker.results']() });
    expect(api.userSearch).toHaveBeenCalledTimes(1);
    expect(api.userSearch.mock.calls[0][0]).toMatchObject({ query: { q: 'bob' } });
    // Each result names the user, the username and the email; a member already in the Role cannot be picked again.
    const bob = within(results).getByRole('option', { name: /Bob/ });
    expect(bob).toHaveTextContent('@bob');
    expect(bob).toHaveTextContent('bob@example.com');
    const alice = within(results).getByRole('option', { name: /Alice/ });
    expect(alice).toHaveAttribute('aria-disabled', 'true');
    expect(alice).toHaveTextContent(m['user_picker.taken']());

    // Picking sends that user's id through the usual add.
    fireEvent.click(bob);
    expect(await screen.findByTestId('user-picker-chosen')).toHaveTextContent('Bob');
    api.memberPost.mockImplementationOnce(() => respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', roleIds: [EDITORS], generation: 2 }));
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.add_member']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_succeeded']()));
    expect(api.memberPost.mock.calls[0][0]).toMatchObject({ param: { id: EDITORS }, json: { userId: NEW_USER } });
    // A finished add clears the choice for the next one.
    expect(await screen.findByLabelText(m['user_picker.search_label']())).toHaveValue('');

    // No match, then a failed search.
    api.userSearch.mockImplementationOnce(() => respond(200, { users: [], pager: { next: null } }));
    fireEvent.change(searchField(), { target: { value: 'nobody' } });
    expect(await screen.findByText(m['user_picker.no_users']())).toBeInTheDocument();
    api.userSearch.mockImplementationOnce(() => respond(500, { error: { code: 'INTERNAL_ERROR', message: 'boom' } }));
    fireEvent.change(searchField(), { target: { value: 'broken' } });
    expect(await screen.findByText(m['user_picker.search_failed']())).toBeInTheDocument();
  });

  it.each([
    [400, 'VALIDATION_ERROR', () => m['admin.roles.add_error_invalid_user']()],
    [404, 'NOT_FOUND', () => m['admin.roles.add_error_not_found']()],
    [409, 'ALREADY_A_MEMBER', () => m['admin.roles.add_error_already_member']()],
    [409, 'ROLE_INACTIVE', () => m['admin.roles.add_error_role_inactive']()],
    [409, 'ROLE_IMPLICIT', () => m['admin.roles.add_error_role_implicit']()],
    [409, 'ROLE_LIMIT_EXCEEDED', () => m['admin.roles.add_error_user_role_limit']()],
    [409, 'ACTOR_GENERATION_STALE', () => m['admin.roles.add_error_user_changed']()],
    [409, 'AUTHORIZATION_OPERATION_IN_PROGRESS', () => m['admin.roles.add_error_in_progress']()],
  ])('追加の失敗 %i %s は追加フォームにその理由を出し、選び直すと消える', async (statusCode, code, message) => {
    api.usersGet.mockImplementation(() => respond(200, { users: [], pager: { next: null } }));
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    await chooseUser();
    api.memberPost.mockImplementationOnce(() => respond(statusCode, { error: { code, message: 'refused', details: {} } }));
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.add_member']() }));
    expect(await screen.findByTestId('member-add-error')).toHaveTextContent(message());
    // The choice stays for another try; choosing again clears the reason.
    fireEvent.click(within(screen.getByTestId('user-picker-chosen')).getByRole('button', { name: m['user_picker.change']() }));
    expect(screen.queryByTestId('member-add-error')).not.toBeInTheDocument();
  });

  it('コード単体の再送拒否でも追加フォームに理由を出し、未知のコードは一般的な文言にする', async () => {
    api.usersGet.mockImplementation(() => respond(200, { users: [], pager: { next: null } }));
    renderPage();
    fireEvent.click(await findRoleRow('Editors'));
    await chooseUser();
    api.memberPost.mockImplementationOnce(() => respond(409, { error: { code: 'NOT_FOUND', message: 'Not found' } }));
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.add_member']() }));
    expect(await screen.findByTestId('member-add-error')).toHaveTextContent(m['admin.roles.add_error_not_found']());
    api.memberPost.mockImplementationOnce(() => respond(409, { error: { code: 'IDEMPOTENCY_KEY_CONFLICT', message: 'conflict' } }));
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.add_member']() }));
    await waitFor(() => expect(screen.getByTestId('member-add-error')).toHaveTextContent(m['errors.idempotency_key_conflict']()));
  });
});
