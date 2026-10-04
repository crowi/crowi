import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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
  keysGet: vi.fn(),
  keyPut: vi.fn(),
  keyDelete: vi.fn(),
  lookupGet: vi.fn(),
  usersGet: vi.fn(),
}));

vi.mock('@/lib/api-client', () => ({
  apiClient: {
    admin: {
      users: { $get: api.usersGet },
      roles: {
        $get: api.rolesGet,
        $post: api.rolePost,
        'external-key': { $get: api.lookupGet },
        ':id': {
          $put: api.rolePut,
          $delete: api.roleDelete,
          members: { $get: api.membersGet, $post: api.memberPost, ':userId': { $delete: api.memberDelete } },
          usage: { $get: api.usageGet },
          'external-keys': { $get: api.keysGet },
          'external-key': { $put: api.keyPut, $delete: api.keyDelete },
        },
      },
    },
  },
}));

import { m } from '@paraglide/messages.js';
import AdminRolesPage from './page';

const respond = (status: number, body: unknown) => Promise.resolve({ status, json: async () => body });
const EDITORS = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const EVERYONE = 'eeeeeeeeeeeeeeeeeeeeeeee';
const OTHER_ROLE = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const USER = 'cccccccccccccccccccccccc';
const GONE_USER = 'dddddddddddddddddddddddd';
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
  api.keysGet.mockImplementation(() =>
    respond(200, {
      items: [{ id: '8'.repeat(24), provider: 'okta', externalId: 'group-1', roleId: EDITORS, createdAt: '2026-09-01T00:00:00.000Z' }],
      next: null,
    }),
  );
  api.lookupGet.mockImplementation(() =>
    respond(200, { item: { id: '9'.repeat(24), provider: 'okta', externalId: 'group-1', roleId: OTHER_ROLE, createdAt: '2026-09-01T00:00:00.000Z' } }),
  );
});

afterEach(() => {
  cleanup();
});

describe('AdminRolesPage', () => {
  it('D-2b / D-5 の一覧 / everyone usage / unhealthy 表示、再読込後の外部鍵一覧から解除・taken pair の対応先表示。E-1 の failed replay で members / usage / GET /admin/users の全頁 ID・status 照合（後続頁・不在）・pair lookup 再読込、再確認と key 維持、202 / 後続409表示', async () => {
    renderPage();
    // everyone: no member operations, "all authenticated users", and its root usage.
    fireEvent.click(await screen.findByRole('button', { name: 'everyone' }));
    const members = await screen.findByRole('heading', { name: m['admin.roles.members_heading']() });
    expect(within(members.parentElement as HTMLElement).getByText(m['admin.roles.everyone_members']())).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: m['admin.roles.add_member']() })).not.toBeInTheDocument();
    expect(await screen.findByText(m['admin.roles.usage_level']({ level: 'manage' }))).toBeInTheDocument();
    expect(screen.getByText(m['admin.roles.scope_root']())).toBeInTheDocument();

    // An explicit Role: its usage with a readable path, an unhealthy row and a hidden path.
    fireEvent.click(screen.getByRole('button', { name: 'Editors' }));
    expect(await screen.findByText('/team')).toBeInTheDocument();
    expect(screen.getByText(m['admin.roles.usage_unhealthy']({ code: 'count-mismatch' }))).toBeInTheDocument();
    expect(screen.getByText(m['admin.roles.path_hidden']())).toBeInTheDocument();

    // The external key from the reloaded list is unset with its exact pair; the refusal shows who holds the pair now.
    api.keyDelete.mockImplementationOnce(() => respond(409, { error: { code: 'EXTERNAL_KEY_TAKEN', message: 'taken' } }));
    const keysList = await screen.findByRole('list', { name: m['admin.roles.external_keys_heading']() });
    const keysBefore = api.keysGet.mock.calls.length;
    fireEvent.click(within(keysList).getByRole('button', { name: m['admin.roles.unset_external_key']() }));
    await waitFor(() => expect(api.keyDelete).toHaveBeenCalledTimes(1));
    expect(api.keyDelete.mock.calls[0][0]).toMatchObject({ param: { id: EDITORS }, json: { provider: 'okta', externalId: 'group-1' } });
    expect(await screen.findByTestId('external-key-owner')).toHaveTextContent(OTHER_ROLE);
    expect(api.lookupGet).toHaveBeenCalledWith({ query: { provider: 'okta', externalId: 'group-1' } });
    await waitFor(() => expect(api.keysGet.mock.calls.length).toBeGreaterThan(keysBefore));

    // A replayed refusal of a membership add: members and usage are read again, and the user is looked up across every page by id.
    api.memberPost.mockImplementationOnce(() => respond(409, { error: { code: 'NOT_FOUND', message: 'Not found' } }));
    api.usersGet
      .mockImplementationOnce(() => respond(200, { users: [{ _id: 'x'.repeat(24), status: 2 }], pager: { next: 2 } }))
      .mockImplementationOnce(() => respond(200, { users: [{ _id: USER, status: 5 }], pager: { next: null } }));
    const membersBefore = api.membersGet.mock.calls.length;
    const usageBefore = api.usageGet.mock.calls.length;
    fireEvent.change(screen.getByLabelText(m['admin.roles.field_user_id']()), { target: { value: USER } });
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.add_member']() }));
    expect(await screen.findByTestId('user-recheck')).toHaveTextContent(m['admin.roles.user_recheck_found']({ userId: USER, status: '5' }));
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
    await waitFor(() => expect(screen.getByTestId('user-recheck')).toHaveTextContent(m['admin.roles.user_recheck_missing']({ userId: USER })));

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
    fireEvent.click(await screen.findByRole('button', { name: 'Editors' }));
    await screen.findByLabelText(m['admin.roles.field_description']());

    // Another administrator renames the Role; the reload brings the new name into the list while this edit is open.
    api.rolesGet.mockImplementation(() =>
      respond(200, { items: [{ ...role(EDITORS, 'Writers', 'explicit', 2) }, role(EVERYONE, 'everyone', 'implicit-all')], next: null }),
    );
    fireEvent.click(screen.getByRole('button', { name: m['admin.authorization.reload']() }));
    expect(await screen.findByRole('button', { name: 'Writers' })).toBeInTheDocument();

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
    fireEvent.click(await screen.findByRole('button', { name: 'Editors' }));
    const userField = await screen.findByLabelText(m['admin.roles.field_user_id']());

    // A 202 for one add, then a different request refused outright: the refusal is shown, the pending add stays held.
    api.memberPost.mockImplementationOnce(() => respond(202, { operationId: 'o'.repeat(24), outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' }));
    fireEvent.change(userField, { target: { value: USER } });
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

  it('D-2b の外部鍵一覧は next を辿って後続頁の対応付けを表示し、その正確な pair を解除できる', async () => {
    const mapping = (n: number) => ({
      id: n.toString(16).padStart(24, '0'),
      provider: 'okta',
      externalId: `group-${n}`,
      roleId: EDITORS,
      createdAt: '2026-09-01T00:00:00.000Z',
    });
    const firstPage = Array.from({ length: 100 }, (_, i) => mapping(i + 1));
    api.keysGet.mockImplementation(({ query }: { query: { after?: string; limit?: string } }) =>
      respond(200, query.after === undefined ? { items: firstPage, next: firstPage[99].id } : { items: [mapping(101)], next: null }),
    );
    api.keyDelete.mockImplementation(() =>
      respond(200, {
        operationId: 'o'.repeat(24),
        outcome: 'applied',
        externalKey: { provider: 'okta', externalId: 'group-101', roleId: EDITORS, present: false },
      }),
    );
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Editors' }));
    const list = await screen.findByRole('list', { name: m['admin.roles.external_keys_heading']() });
    await within(list).findByText('okta / group-100');
    expect(within(list).queryByText('okta / group-101')).not.toBeInTheDocument();

    // The 101st mapping is on the next page, reached with the cursor the first page returned.
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.next_page']() }));
    const row = (await within(list).findByText('okta / group-101')).closest('li') as HTMLElement;
    expect(api.keysGet).toHaveBeenLastCalledWith({ param: { id: EDITORS }, query: { after: firstPage[99].id, limit: '100' } });
    expect(screen.queryByRole('button', { name: m['admin.roles.next_page']() })).not.toBeInTheDocument();
    fireEvent.click(within(row).getByRole('button', { name: m['admin.roles.unset_external_key']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_succeeded']()));
    expect(api.keyDelete.mock.calls[0][0]).toMatchObject({ param: { id: EDITORS }, json: { provider: 'okta', externalId: 'group-101' } });

    // Back to the first page.
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.first_page']() }));
    await within(list).findByText('okta / group-1');
  });

  it('D-5 の User 欠損表示と所属削除操作、D-3 の remove を User 再確認の不在で止めない', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Editors' }));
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
    fireEvent.click(await screen.findByRole('button', { name: 'Editors' }));
    const list = await screen.findByRole('list', { name: m['admin.roles.members_heading']() });

    // The first removal gets no answer: its key is held for a status check.
    api.memberDelete.mockImplementationOnce(() => Promise.reject(new TypeError('network down')));
    fireEvent.click(within(within(list).getByText(/Alice/).closest('li') as HTMLElement).getByRole('button', { name: m['admin.roles.remove_member']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_unknown']()));
    const heldKey = keyOf(api.memberDelete.mock.calls[0]);

    // Another Role is open when the status check is made.
    fireEvent.click(screen.getByRole('button', { name: 'everyone' }));
    await screen.findByText(m['admin.roles.usage_level']({ level: 'manage' }));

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
    fireEvent.click(await screen.findByRole('button', { name: 'Editors' }));
    const list = await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    api.memberDelete.mockImplementationOnce(() => Promise.reject(new TypeError('network down')));
    fireEvent.click(within(within(list).getByText(/Alice/).closest('li') as HTMLElement).getByRole('button', { name: m['admin.roles.remove_member']() }));
    await waitFor(() => expect(status()).toHaveTextContent(m['admin.authorization.status_unknown']()));
    const heldKey = keyOf(api.memberDelete.mock.calls[0]);

    // The administrator walks to another page of the Role list, where the removal's Role is not listed, and opens a Role there.
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.next_page']() }));
    fireEvent.click(await screen.findByRole('button', { name: 'everyone' }));
    await screen.findByText(m['admin.roles.usage_level']({ level: 'manage' }));
    expect(screen.queryByRole('button', { name: 'Editors' })).not.toBeInTheDocument();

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
    fireEvent.click(await screen.findByRole('button', { name: 'Editors' }));
    await screen.findByRole('list', { name: m['admin.roles.members_heading']() });
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.next_page']() }));
    await screen.findByRole('button', { name: 'everyone' });
    expect(screen.getByRole('list', { name: m['admin.roles.members_heading']() })).toBeInTheDocument();

    api.roleDelete.mockImplementationOnce(() => respond(200, { operationId: 'o'.repeat(24), outcome: 'applied', roleIds: [EDITORS], generation: 4 }));
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.delete']() }));
    await waitFor(() => expect(screen.queryByRole('list', { name: m['admin.roles.members_heading']() })).not.toBeInTheDocument());
    expect(api.roleDelete.mock.calls[0][0]).toMatchObject({ param: { id: EDITORS } });
  });

  it('所属削除の応答を失ったあとその Role を削除すると、保持中の所属削除の要求と開き直し先から外れ、削除済みの Role は再表示されない', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Editors' }));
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
    expect(screen.queryByLabelText(m['admin.roles.field_user_id']())).not.toBeInTheDocument();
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
    fireEvent.click(await screen.findByRole('button', { name: 'Editors' }));
    const list = await screen.findByRole('list', { name: m['admin.roles.members_heading']() });

    let answerRemoval: (value: unknown) => void = () => {};
    api.memberDelete.mockImplementationOnce(() => new Promise((resolve) => (answerRemoval = resolve)));
    fireEvent.click(within(within(list).getByText(/Alice/).closest('li') as HTMLElement).getByRole('button', { name: m['admin.roles.remove_member']() }));
    await waitFor(() => expect(api.memberDelete).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.next_page']() }));
    fireEvent.click(await screen.findByRole('button', { name: 'everyone' }));
    await screen.findByText(m['admin.roles.usage_level']({ level: 'manage' }));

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
    fireEvent.change(screen.getByLabelText(m['admin.roles.field_user_id']()), { target: { value: USER } });
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.add_member']() }));
    await waitFor(() => expect(api.memberPost).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'everyone' }));
    await waitFor(() => expect(screen.queryByLabelText(m['admin.roles.field_user_id']())).not.toBeInTheDocument());

    answerAdd({ status: 409, json: async () => ({ error: { code: 'NOT_FOUND', message: 'Not found' } }) });
    expect(await screen.findByTestId('user-recheck')).toHaveTextContent(m['admin.roles.user_recheck_missing']({ userId: USER }));
  });

  it('E-1 の User 再確認で GET /admin/users が失敗しても例外を漏らさず、確認できなかったことを表示する', async () => {
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Editors' }));
    await screen.findByLabelText(m['admin.roles.field_user_id']());
    api.memberPost.mockImplementationOnce(() => respond(409, { error: { code: 'NOT_FOUND', message: 'Not found' } }));
    api.usersGet.mockImplementationOnce(() => Promise.reject(new TypeError('network down')));
    fireEvent.change(screen.getByLabelText(m['admin.roles.field_user_id']()), { target: { value: USER } });
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.add_member']() }));
    expect(await screen.findByTestId('user-recheck')).toHaveTextContent(m['admin.roles.user_recheck_failed']({ userId: USER }));

    // A later page failing to load is the same: shown, not thrown.
    api.memberPost.mockImplementationOnce(() => respond(409, { error: { code: 'NOT_FOUND', message: 'Not found' } }));
    api.usersGet
      .mockImplementationOnce(() => respond(200, { users: [], pager: { next: 2 } }))
      .mockImplementationOnce(() => respond(500, { error: { code: 'INTERNAL_ERROR', message: 'boom' } }));
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.add_member']() }));
    await waitFor(() => expect(api.usersGet).toHaveBeenCalledTimes(3));
    expect(screen.getByTestId('user-recheck')).toHaveTextContent(m['admin.roles.user_recheck_failed']({ userId: USER }));
  });
});
