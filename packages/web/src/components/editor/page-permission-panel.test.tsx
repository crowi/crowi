import * as m from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The panel with its real hooks and store; only the typed API client and the signed-in user are faked. */
const api = vi.hoisted(() => ({
  summary: vi.fn(),
  policy: vi.fn(),
  affected: vi.fn(),
  put: vi.fn(),
  del: vi.fn(),
  admin: vi.fn(),
  adminRoles: vi.fn(),
  users: vi.fn(),
  myRoles: vi.fn(),
  linkKey: vi.fn(),
  linkRegenerate: vi.fn(),
  claimants: vi.fn(),
  revoke: vi.fn(),
  progress: vi.fn(),
}));
const { useAuth } = vi.hoisted(() => ({ useAuth: vi.fn() }));

vi.mock('@/lib/api-client', () => ({
  apiClient: {
    pages: {
      'access-operations': { ':operationId': { $get: api.progress } },
      ':pageId': {
        access: {
          summary: { $get: api.summary },
          policy: { $get: api.policy, $put: api.put, $delete: api.del },
          affected: { $get: api.affected },
          'link-share': { $get: api.linkKey, regenerate: { $post: api.linkRegenerate }, claims: { $get: api.claimants, ':userId': { $delete: api.revoke } } },
        },
      },
    },
    admin: new Proxy({}, { get: (_target, key) => (key === 'roles' ? { $get: api.adminRoles } : api.admin) }),
    users: { $get: api.users },
    me: { roles: { $get: api.myRoles } },
  },
}));
vi.mock('@/lib/use-auth', () => ({ useAuth }));
vi.mock('next/link', () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode } & React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { CONTENT_BOUNDARY_CLASS } from '@/components/page-view/page-content-boundary';
import { levelLabel } from '@/lib/page-access-labels';
import { getPageAccessOperationStore } from '@/lib/page-access-operation-store';
import { PagePermissionPanel } from './page-permission-panel';
import { PagePermissionSheet } from './page-permission-sheet';
import { PageSettingsDrawer } from './page-settings-drawer';

const respond = (status: number, body: unknown) => Promise.resolve({ status, json: async () => body });
const id = (c: string) => c.repeat(24);
const EVERYONE = id('e');
const ROOT_POLICY = id('a');
const ROOT_HEAD = id('b');
const OWN_POLICY = id('c');
const OWN_HEAD = id('d');
const DIGEST = 'f'.repeat(64);

const ALL_OPERATIONS = { readContent: true, addComment: true, editContent: true, revertRevision: true, writeAttachments: true, changePolicy: true };
const summary = (overrides: Record<string, unknown> = {}) => ({
  authorityMode: 'model',
  accountLevel: 'manage',
  effectiveLevel: 'manage',
  operations: ALL_OPERATIONS,
  canManage: true,
  policyState: 'inherited',
  inheritedFrom: { kind: 'root', path: null },
  linkClaimantEnabled: false,
  ownPolicyAllowed: true,
  ...overrides,
});
const LEGACY = {
  authorityMode: 'legacy',
  accountLevel: null,
  operations: null,
  effectiveLevel: null,
  canManage: false,
  policyState: null,
  inheritedFrom: null,
  linkClaimantEnabled: null,
};
const inheritedPolicy = (overrides: Record<string, unknown> = {}) => ({
  view: 'manager',
  policyState: 'inherited',
  policyId: ROOT_POLICY,
  headRevision: ROOT_HEAD,
  authorizationEpoch: 1,
  bindings: [{ principalType: 'role', principalId: EVERYONE, level: 'manage' }],
  everyoneRoleId: EVERYONE,
  expectedRevision: null,
  inheritedPolicy: null,
  roleNames: {},
  userNames: {},
  ...overrides,
});
const explicitPolicy = (overrides: Record<string, unknown> = {}) => ({
  view: 'manager',
  policyState: 'explicit',
  policyId: OWN_POLICY,
  headRevision: OWN_HEAD,
  authorizationEpoch: 1,
  bindings: [{ principalType: 'user', principalId: id('1'), level: 'manage' }],
  everyoneRoleId: EVERYONE,
  expectedRevision: OWN_HEAD,
  inheritedPolicy: {
    policyId: ROOT_POLICY,
    headRevision: ROOT_HEAD,
    authorizationEpoch: 1,
    inheritedFrom: { kind: 'root', path: null },
    bindings: [
      { principalType: 'role', principalId: EVERYONE, level: 'read' },
      { principalType: 'user', principalId: id('2'), level: 'edit' },
    ],
  },
  roleNames: {},
  userNames: { [id('2')]: { name: 'Ken', username: 'ken' } },
  ...overrides,
});

const member = (c: string, name: string) => ({ _id: id(c), name, username: name.toLowerCase(), image: null });
/** The member directory: active users only, so id('1') (a user who left) is not in it. */
const DIRECTORY = [member('2', 'Ken'), member('4', 'Mio')];
const directoryPage = (users: unknown[]) =>
  Promise.resolve({ ok: true, status: 200, json: async () => ({ users, pager: { prev: null, next: null, offset: 0 }, total: users.length }) });

/** The Roles the signed-in manager belongs to (GET /me/roles): never everyone, whose membership is implicit. */
const WRITERS = { id: id('3'), name: 'Writers' };
const MY_ROLES = [WRITERS, { id: id('5'), name: 'Editors' }];
const adminRole = (
  roleId: string,
  displayName: string,
  membership: 'explicit' | 'implicit-all' = 'explicit',
  ownership: Record<string, unknown> = { kind: 'unowned' },
) => ({
  ownership,
  id: roleId,
  displayName,
  normalizedName: displayName.toLowerCase(),
  description: '',
  color: null,
  order: 0,
  membership,
  protected: membership === 'implicit-all',
  status: 'active',
  memberCount: 0,
});
/** Every active Role, as the admin Role list returns it: the manager's own two, one they are not in, and everyone. */
const ALL_ROLES = [
  adminRole(EVERYONE, 'everyone', 'implicit-all'),
  adminRole(WRITERS.id, 'Writers'),
  adminRole(id('5'), 'Editors'),
  adminRole(id('6'), 'Auditors'),
];

const SUCCESS = { operationId: id('9'), outcome: 'applied', action: 'put', policyId: OWN_POLICY, policyRevision: OWN_HEAD };
const confirmRefusal = { error: { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', message: 'x', details: { digest: DIGEST, reason: 'no-actionable-manager' } } };
const staleRefusal = { error: { code: 'POLICY_REVISION_STALE', message: 'x' } };

const callArg = (fn: ReturnType<typeof vi.fn>, index: number) => fn.mock.calls[index][0] as { header: Record<string, string>; json: Record<string, unknown> };
const keyOf = (fn: ReturnType<typeof vi.fn>, index: number) => callArg(fn, index).header['idempotency-key'];

function renderPanel(props: { pageId?: string | null; open?: boolean; pagePath?: string } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 60_000 } } });
  const utils = render(
    <QueryClientProvider client={client}>
      <PagePermissionPanel pageId={props.pageId === undefined ? 'page1' : props.pageId} pagePath={props.pagePath ?? '/docs'} open={props.open ?? true} />
    </QueryClientProvider>,
  );
  const reopen = (open: boolean) =>
    utils.rerender(
      <QueryClientProvider client={client}>
        <PagePermissionPanel pageId="page1" pagePath="/docs" open={open} />
      </QueryClientProvider>,
    );
  return { client, reopen, ...utils };
}

const button = (name: string) => screen.getByRole('button', { name });
const ready = () => waitFor(() => expect(screen.queryByTestId('page-access-summary')).not.toBeNull());
const combobox = (name: string, scope: HTMLElement = document.body) => within(scope).getByRole('combobox', { name });
const roleTrigger = (scope?: HTMLElement) => combobox(m['edit.page_access.principal_id'](), scope);
/** Waits for a Role row's select to have the manager's own Roles loaded. */
const rolesLoaded = (scope?: HTMLElement) => waitFor(() => expect(roleTrigger(scope)).toBeEnabled());

/** Opens a Radix Select by its trigger and picks the option with this visible text. */
const pick = (trigger: HTMLElement, option: string) => {
  act(() => trigger.click());
  const choice = screen.getAllByRole('option').find((candidate) => candidate.textContent === option);
  if (!choice)
    throw new Error(
      `no option "${option}" in ${screen
        .getAllByRole('option')
        .map((o) => o.textContent)
        .join(', ')}`,
    );
  act(() => choice.click());
};

/** Opens a Radix Select by its trigger, reads its options as [text, disabled], and closes it again. */
const optionsOf = (trigger: HTMLElement) => {
  act(() => trigger.click());
  const options = screen.getAllByRole('option').map((option) => [option.textContent, option.getAttribute('aria-disabled') === 'true'] as const);
  fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' });
  expect(screen.queryByRole('listbox')).toBeNull();
  return options;
};
const optionTexts = (trigger: HTMLElement) => optionsOf(trigger).map(([text]) => text);

beforeEach(() => {
  Element.prototype.scrollIntoView ??= vi.fn();
  Element.prototype.hasPointerCapture ??= vi.fn(() => false);
  Element.prototype.releasePointerCapture ??= vi.fn();
  for (const fn of Object.values(api)) fn.mockReset();
  window.localStorage.clear();
  useAuth.mockReturnValue({ user: { id: 'u1', admin: false }, isAuthenticated: true });
  api.summary.mockImplementation(() => respond(200, summary()));
  api.policy.mockImplementation(() => respond(200, inheritedPolicy()));
  api.myRoles.mockImplementation(() => respond(200, { roles: MY_ROLES }));
  api.adminRoles.mockImplementation(() => respond(200, { items: ALL_ROLES, next: null }));
  api.users.mockImplementation(({ query }: { query: { q?: string } }) =>
    directoryPage(query.q ? DIRECTORY.filter((user) => user.name.toLowerCase().includes((query.q as string).toLowerCase())) : DIRECTORY),
  );
});

afterEach(() => {
  cleanup();
});

describe('U-2 の inherited/explicit、root と null path、bindings と source を一組で固定し background refetch で base を付け替えない', () => {
  it('shows where the settings come from — the root, a readable path, or a page that cannot be named', async () => {
    renderPanel();
    await ready();
    const status = () => screen.getByTestId('page-access-summary');
    const source = () => screen.getByTestId('page-access-inherited-from');
    expect(within(status()).getByText(m['edit.page_access.state_inherited']())).toBeTruthy();
    expect(within(status()).getByText(m['edit.page_access.status_source']())).toBeTruthy();
    expect(source()).toHaveTextContent(m['edit.page_access.source_root']());
    cleanup();

    api.summary.mockImplementation(() => respond(200, summary({ inheritedFrom: { kind: 'page', path: '/team' } })));
    renderPanel();
    await ready();
    expect(source()).toHaveTextContent('/team');
    expect(source()).toHaveAttribute('title', '/team');
    cleanup();

    api.summary.mockImplementation(() => respond(200, summary({ inheritedFrom: { kind: 'page', path: null } })));
    renderPanel();
    await ready();
    expect(source()).toHaveTextContent(m['edit.page_access.source_hidden']());
    cleanup();

    api.summary.mockImplementation(() => respond(200, summary({ policyState: 'explicit', inheritedFrom: null })));
    api.policy.mockImplementation(() => respond(200, explicitPolicy()));
    renderPanel();
    await ready();
    expect(screen.getByText(m['edit.page_access.state_explicit']())).toBeTruthy();
  });

  it('fixes the bindings and the inherited source together when an own policy is started, whatever is read later', async () => {
    const { client } = renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.create_own']() }));
    // A background read brings a newer head; the draft keeps the one it started from.
    api.policy.mockImplementation(() => respond(200, inheritedPolicy({ headRevision: id('7'), bindings: [] })));
    await act(async () => {
      await client.invalidateQueries();
    });
    api.put.mockImplementation(() => respond(200, SUCCESS));
    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    expect(callArg(api.put, 0).json).toEqual({
      expectedRevision: null,
      expectedInheritedSource: { policyId: ROOT_POLICY, headRevision: ROOT_HEAD },
      bindings: [{ principalType: 'role', principalId: EVERYONE, level: 'manage' }],
    });
  });
});

describe('R-3/C-4: a Page whose settings cannot be verified answers 404 with the recovery guidance', () => {
  it('tells everyone to contact the operator and links an administrator to the recovery listing', async () => {
    api.summary.mockImplementation(() => respond(404, { error: { code: 'PAGE_NOT_FOUND' } }));
    renderPanel();
    await waitFor(() => expect(screen.getByText(m['edit.page_access.not_found']())).toBeTruthy());
    expect(screen.getByText(m['edit.page_access.confirm_contact_admin']())).toBeTruthy();
    expect(screen.queryByText(m['edit.page_access.confirm_admin_repair']())).toBeNull();
    expect(screen.queryByText(m['edit.page_access.confirm_admin_link']())).toBeNull();
    cleanup();

    useAuth.mockReturnValue({ user: { id: 'u1', admin: true }, isAuthenticated: true });
    renderPanel();
    await waitFor(() => expect(screen.getByText(m['edit.page_access.not_found']())).toBeTruthy());
    expect(screen.getByText(m['edit.page_access.confirm_admin_repair']())).toBeTruthy();
    expect(screen.queryByText(m['edit.page_access.confirm_contact_admin']())).toBeNull();
    expect(screen.getByText(m['edit.page_access.confirm_admin_link']()).closest('a')?.getAttribute('href')).toBe('/admin/access#permission-recovery');
  });
});

describe('U-2/R-2: explicit の解除確定前に継承先 path と全 binding の要約を表示、root/非公開を区別。preview 未取得/失敗は確定不可、現在 revision と preview source を DELETE body に固定し refetch で付け替えない', () => {
  beforeEach(() => {
    api.summary.mockImplementation(() => respond(200, summary({ policyState: 'explicit', inheritedFrom: null })));
  });

  it('previews where a removal lands and every binding there before it is sent, and sends the pinned revision and source', async () => {
    api.policy.mockImplementation(() => respond(200, explicitPolicy()));
    const { client } = renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.revert']() }));
    const preview = screen.getByTestId('page-access-removal-preview');
    expect(within(preview).getByText(m['edit.page_access.inherited_from_root']())).toBeTruthy();
    expect(within(preview).getByTestId('page-access-everyone')).toHaveTextContent(m['edit.page_access.everyone_level_label']());
    expect(await within(preview).findByText(`${m['edit.page_access.principal_user']()} Ken (@ken)`)).toBeTruthy();
    expect(api.del).not.toHaveBeenCalled();

    api.policy.mockImplementation(() =>
      respond(200, explicitPolicy({ expectedRevision: id('6'), inheritedPolicy: { ...explicitPolicy().inheritedPolicy, headRevision: id('5') } })),
    );
    await act(async () => {
      await client.invalidateQueries();
    });
    api.del.mockImplementation(() => respond(200, { ...SUCCESS, action: 'delete' }));
    fireEvent.click(within(preview).getByRole('button', { name: m['edit.page_access.revert_confirm']() }));
    await waitFor(() => expect(api.del).toHaveBeenCalledTimes(1));
    expect(callArg(api.del, 0).json).toEqual({ expectedRevision: OWN_HEAD, expectedInheritedSource: { policyId: ROOT_POLICY, headRevision: ROOT_HEAD } });
  });

  it('names a hidden ancestor as such, and offers no removal while the preview is missing', async () => {
    api.policy.mockImplementation(() =>
      respond(200, explicitPolicy({ inheritedPolicy: { ...explicitPolicy().inheritedPolicy, inheritedFrom: { kind: 'page', path: null } } })),
    );
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.revert']() }));
    expect(within(screen.getByTestId('page-access-removal-preview')).getByText(m['edit.page_access.inherited_from_hidden']())).toBeTruthy();
    cleanup();

    api.policy.mockImplementation(() => respond(200, explicitPolicy({ inheritedPolicy: null })));
    renderPanel();
    await ready();
    const revert = await screen.findByRole('button', { name: m['edit.page_access.revert']() });
    expect((revert as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(m['edit.page_access.revert_preview_unavailable']())).toBeTruthy();
    cleanup();

    api.policy.mockImplementation(() => respond(500, {}));
    renderPanel();
    await ready();
    await waitFor(() => expect(screen.getByText(m['edit.page_access.load_failed']())).toBeTruthy());
    expect(screen.queryByRole('button', { name: m['edit.page_access.revert']() })).toBeNull();
  });
});

describe('U-3 の everyoneRoleId、Role/user、none、admin API を呼ばない', () => {
  it('shows everyone by its Role id, edits Role and user rows, allows none only for a user, and never calls an admin route', async () => {
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.create_own']() }));
    expect(screen.getByRole('group', { name: m['edit.page_access.everyone_level_label']() })).toBeTruthy();
    fireEvent.click(button(m['edit.page_access.add_role']()));
    fireEvent.click(button(m['edit.page_access.add_user']()));
    // A Role row offers the Roles the manager belongs to, by name.
    await rolesLoaded();
    pick(roleTrigger(), WRITERS.name);
    // A user row is chosen by searching the member directory, never the admin user list.
    fireEvent.change(screen.getByLabelText(m['user_picker.search_label']()), { target: { value: 'mi' } });
    const results = await screen.findByRole('listbox', { name: m['user_picker.results']() });
    expect(api.users.mock.calls.at(-1)?.[0]).toMatchObject({ query: { q: 'mi' } });
    fireEvent.click(within(results).getByRole('option', { name: /Mio/ }));
    expect(await within(screen.getByTestId('user-picker-chosen')).findByText('Mio')).toBeTruthy();
    const levels = screen.getAllByRole('combobox', { name: m['edit.page_access.level']() });
    // Role rows offer no `none`; user rows do.
    expect(optionTexts(levels[0])).not.toContain(levelLabel('none'));
    expect(optionTexts(levels[1])).toContain(levelLabel('none'));
    pick(levels[1], levelLabel('none'));
    api.put.mockImplementation(() => respond(200, SUCCESS));
    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    expect(callArg(api.put, 0).json.bindings).toEqual([
      { principalType: 'role', principalId: EVERYONE, level: 'manage' },
      { principalType: 'role', principalId: id('3'), level: 'read' },
      { principalType: 'user', principalId: id('4'), level: 'none' },
    ]);
    expect(api.admin).not.toHaveBeenCalled();
    expect(api.adminRoles).not.toHaveBeenCalled();
  });
});

describe('a Role whose members a sign-in provider manages says so in the chooser', () => {
  const managed = [
    adminRole(EVERYONE, 'everyone', 'implicit-all'),
    adminRole(WRITERS.id, 'Writers', 'explicit', { kind: 'owned', provider: 'discord' }),
    adminRole(id('5'), 'Editors', 'explicit', { kind: 'conflicted', providers: ['discord', 'other'] }),
  ];
  const openRoleRow = async () => {
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.create_own']() }));
    fireEvent.click(button(m['edit.page_access.add_role']()));
    await rolesLoaded();
  };

  it('adds the provider or the conflict to the name for an administrator', async () => {
    useAuth.mockReturnValue({ user: { id: 'u1', admin: true }, isAuthenticated: true });
    api.adminRoles.mockImplementation(() => respond(200, { items: managed, next: null }));
    await openRoleRow();

    expect(optionTexts(roleTrigger())).toEqual([
      m['admin.access.role_owned_suffix']({ name: 'Writers', provider: 'discord' }),
      m['admin.access.role_conflicted_suffix']({ name: 'Editors' }),
    ]);
  });

  it('keeps the plain name for a manager who is not an administrator', async () => {
    await openRoleRow();

    expect(optionTexts(roleTrigger())).toEqual(MY_ROLES.map((role) => role.name));
  });
});

describe('U-3/R-5: link-holder 有効化で * 行を追加、read/comment/edit のみ選択可能で manage がなく、level 選択を保存 body に反映、無効化で行を除去し他の bindings を維持', () => {
  it('adds and removes the * row, offers no manage, and keeps the other rows', async () => {
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.create_own']() }));
    const toggle = screen.getByLabelText(m['edit.page_access.link_holder_toggle']());
    fireEvent.click(toggle);
    const select = combobox(m['edit.page_access.principal_link_holder']());
    expect(optionTexts(select)).toEqual(['read', 'comment', 'edit'].map(levelLabel));
    pick(select, levelLabel('edit'));
    api.put.mockImplementationOnce(() =>
      respond(400, { error: { code: 'VALIDATION_ERROR', message: 'x', details: { bindingErrors: [{ index: 1, code: 'x' }] } } }),
    );
    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    expect(callArg(api.put, 0).json.bindings).toEqual([
      { principalType: 'role', principalId: EVERYONE, level: 'manage' },
      { principalType: 'linkClaimant', principalId: '*', level: 'edit' },
    ]);
    // Save stays disabled until the refusal is handled; a click before that would be dropped.
    await waitFor(() => expect(button(m['edit.page_access.save']())).toBeEnabled());
    fireEvent.click(screen.getByLabelText(m['edit.page_access.link_holder_toggle']()));
    expect(screen.queryByLabelText(m['edit.page_access.principal_link_holder']())).toBeNull();
    api.put.mockImplementationOnce(() => respond(200, SUCCESS));
    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(callArg(api.put, 1).json.bindings).toEqual([{ principalType: 'role', principalId: EVERYONE, level: 'manage' }]);
  });
});

describe('U-2/C-3: ancestor で user を失効後、旧 draft の保存が stale になり再読と見直しを要求する。source を自動更新して再保存しない', () => {
  it('asks to read and review after a stale refusal, and never re-sends the old draft with a newer source', async () => {
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.create_own']() }));
    api.put.mockImplementationOnce(() => respond(409, staleRefusal));
    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(screen.getByText(m['edit.page_access.stale']())).toBeTruthy());
    expect((button(m['edit.page_access.save']()) as HTMLButtonElement).disabled).toBe(true);
    expect(api.put).toHaveBeenCalledTimes(1);

    api.policy.mockImplementation(() => respond(200, inheritedPolicy({ headRevision: id('8') })));
    fireEvent.click(button(m['edit.page_access.reload']()));
    await waitFor(() => expect(screen.getByRole('button', { name: m['edit.page_access.create_own']() })).toBeTruthy());
    // The old draft is gone; nothing was re-sent on its own.
    expect(screen.queryByRole('button', { name: m['edit.page_access.save']() })).toBeNull();
    expect(api.put).toHaveBeenCalledTimes(1);
  });
});

describe('C-2〜C-4 の新 key、code-only 再確認、revision/source 固定、回復文面', () => {
  it('confirms the exact digest and reason under a new key with the recovery wording', async () => {
    api.summary.mockImplementation(() => respond(200, summary({ policyState: 'explicit', inheritedFrom: null })));
    api.policy.mockImplementation(() => respond(200, explicitPolicy()));
    useAuth.mockReturnValue({ user: { id: 'u1', admin: true }, isAuthenticated: true });
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.edit_own']() }));
    api.put.mockImplementationOnce(() => respond(409, confirmRefusal));
    fireEvent.click(button(m['edit.page_access.save']()));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(m['edit.page_access.confirm_body']())).toBeTruthy();
    expect(within(dialog).getByText(m['edit.page_access.confirm_admin_repair']())).toBeTruthy();
    expect(within(dialog).getByText(m['edit.page_access.confirm_admin_link']()).closest('a')?.getAttribute('href')).toBe('/admin/access#permission-recovery');
    expect(dialog.textContent).not.toMatch(/閲覧権|read access is granted/);
    api.put.mockImplementationOnce(() => respond(200, SUCCESS));
    fireEvent.click(within(dialog).getByRole('button', { name: m['edit.page_access.confirm_apply']() }));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(keyOf(api.put, 1)).not.toBe(keyOf(api.put, 0));
    expect(callArg(api.put, 1).json).toEqual({
      ...callArg(api.put, 0).json,
      confirmDestructive: true,
      confirmationDigest: DIGEST,
      confirmationReason: 'no-actionable-manager',
    });
    expect(callArg(api.put, 1).json.expectedRevision).toBe(OWN_HEAD);
  });

  it('re-reads and asks again under a new key when a status check answers with the code alone', async () => {
    const { client } = renderPanel();
    await ready();
    // A held request whose resend is answered by its replayed refusal (code only).
    const store = getPageAccessOperationStore(client);
    const body = { expectedRevision: null, expectedInheritedSource: { policyId: ROOT_POLICY, headRevision: ROOT_HEAD }, bindings: [] };
    act(() => {
      store.register({ method: 'put', body, actorId: 'u1', pageId: 'page1', pagePath: '/docs', authorityMode: 'model', key: 'held-key' });
      store.settle('held-key', { kind: 'pending', operationId: id('9') });
    });
    api.put.mockImplementationOnce(() => respond(409, { error: { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', message: 'x' } }));
    api.put.mockImplementationOnce(() => respond(409, confirmRefusal));
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.held_recheck']() }));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(keyOf(api.put, 0)).toBe('held-key');
    expect(keyOf(api.put, 1)).not.toBe('held-key');
    expect(callArg(api.put, 1).json).toEqual(body);
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
  });
});

describe('caller-loses-manage: a save that leaves the caller unable to manage the Page asks first, resends on confirm, and keeps the draft on cancel', () => {
  const selfRefusal = { error: { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', message: 'x', details: { digest: DIGEST, reason: 'caller-loses-manage' } } };

  beforeEach(() => {
    api.summary.mockImplementation(() => respond(200, summary({ policyState: 'explicit', inheritedFrom: null })));
    api.policy.mockImplementation(() => respond(200, explicitPolicy()));
    useAuth.mockReturnValue({ user: { id: 'u1', admin: true }, isAuthenticated: true });
  });

  const askToSave = async () => {
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.edit_own']() }));
    api.put.mockImplementationOnce(() => respond(409, selfRefusal));
    fireEvent.click(button(m['edit.page_access.save']()));
    return screen.findByRole('alertdialog');
  };

  it('says the caller will no longer manage the Page, without the operator recovery, and resends the exact confirmation under a new key', async () => {
    const dialog = await askToSave();
    expect(within(dialog).getByText(m['edit.page_access.confirm_self_title']())).toBeTruthy();
    expect(within(dialog).getByText(m['edit.page_access.confirm_self_body']())).toBeTruthy();
    expect(within(dialog).queryByText(m['edit.page_access.confirm_body']())).toBeNull();
    expect(within(dialog).queryByText(m['edit.page_access.confirm_contact_admin']())).toBeNull();
    api.put.mockImplementationOnce(() => respond(200, SUCCESS));
    fireEvent.click(within(dialog).getByRole('button', { name: m['edit.page_access.confirm_self_apply']() }));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(keyOf(api.put, 1)).not.toBe(keyOf(api.put, 0));
    expect(callArg(api.put, 1).json).toEqual({
      ...callArg(api.put, 0).json,
      confirmDestructive: true,
      confirmationDigest: DIGEST,
      confirmationReason: 'caller-loses-manage',
    });
  });

  it('words a removal as returning to the inherited settings, and resends the same DELETE confirmed', async () => {
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.revert']() }));
    api.del.mockImplementationOnce(() => respond(409, selfRefusal));
    fireEvent.click(within(screen.getByTestId('page-access-removal-preview')).getByRole('button', { name: m['edit.page_access.revert_confirm']() }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(m['edit.page_access.confirm_self_title']())).toBeTruthy();
    expect(within(dialog).getByText(m['edit.page_access.confirm_self_remove_body']())).toBeTruthy();
    expect(within(dialog).queryByText(m['edit.page_access.confirm_self_body']())).toBeNull();
    expect(within(dialog).queryByRole('button', { name: m['edit.page_access.confirm_self_apply']() })).toBeNull();
    api.del.mockImplementationOnce(() => respond(200, { ...SUCCESS, action: 'delete' }));
    fireEvent.click(within(dialog).getByRole('button', { name: m['edit.page_access.confirm_self_remove_apply']() }));
    await waitFor(() => expect(api.del).toHaveBeenCalledTimes(2));
    expect(callArg(api.del, 1).json).toEqual({
      ...callArg(api.del, 0).json,
      confirmDestructive: true,
      confirmationDigest: DIGEST,
      confirmationReason: 'caller-loses-manage',
    });
  });

  it('keeps the draft when the caller cancels, sending nothing more', async () => {
    const dialog = await askToSave();
    fireEvent.click(within(dialog).getByRole('button', { name: m['common.cancel']() }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(api.put).toHaveBeenCalledTimes(1);
    api.put.mockImplementationOnce(() => respond(409, selfRefusal));
    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(callArg(api.put, 1).json).toEqual(callArg(api.put, 0).json);
  });
});

describe('C-2/C-3/C-5: DELETE の preview 内容確認→manager 不在409→回復案内→新 key の確認済み DELETE。method/revision/source/digest/reason を固定し、code-only は再読、stale は preview を見直すまで再送禁止', () => {
  beforeEach(() => {
    api.summary.mockImplementation(() => respond(200, summary({ policyState: 'explicit', inheritedFrom: null })));
    api.policy.mockImplementation(() => respond(200, explicitPolicy()));
  });

  it('confirms a removal under a new key with the same revision and source, and tells a non-admin to contact the operator', async () => {
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.revert']() }));
    api.del.mockImplementationOnce(() => respond(409, confirmRefusal));
    fireEvent.click(within(screen.getByTestId('page-access-removal-preview')).getByRole('button', { name: m['edit.page_access.revert_confirm']() }));
    const dialog = await screen.findByRole('alertdialog');
    expect(within(dialog).getByText(m['edit.page_access.confirm_contact_admin']())).toBeTruthy();
    expect(within(dialog).queryByText(m['edit.page_access.confirm_admin_link']())).toBeNull();
    api.del.mockImplementationOnce(() => respond(200, { ...SUCCESS, action: 'delete' }));
    fireEvent.click(within(dialog).getByRole('button', { name: m['edit.page_access.confirm_apply']() }));
    await waitFor(() => expect(api.del).toHaveBeenCalledTimes(2));
    expect(api.put).not.toHaveBeenCalled();
    expect(keyOf(api.del, 1)).not.toBe(keyOf(api.del, 0));
    expect(callArg(api.del, 1).json).toEqual({
      expectedRevision: OWN_HEAD,
      expectedInheritedSource: { policyId: ROOT_POLICY, headRevision: ROOT_HEAD },
      confirmDestructive: true,
      confirmationDigest: DIGEST,
      confirmationReason: 'no-actionable-manager',
    });
  });

  it('holds a stale removal until the preview is read again', async () => {
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.revert']() }));
    api.del.mockImplementationOnce(() => respond(409, staleRefusal));
    const confirmButton = within(screen.getByTestId('page-access-removal-preview')).getByRole('button', { name: m['edit.page_access.revert_confirm']() });
    fireEvent.click(confirmButton);
    await waitFor(() => expect(screen.getByText(m['edit.page_access.stale']())).toBeTruthy());
    expect((confirmButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(button(m['edit.page_access.reload']()));
    await waitFor(() => expect(screen.queryByTestId('page-access-removal-preview')).toBeNull());
    expect(api.del).toHaveBeenCalledTimes(1);
  });
});

describe('Q-3/R-4: 60秒内の再表示で旧 bindings を loading 中に出さず、summary の legacy/失敗で policy を取得しない。policy 拒否でも旧値を表示しない', () => {
  it('shows no earlier bindings while a reopen loads, and shows no policy without model authority', async () => {
    const { reopen } = renderPanel();
    await waitFor(() => expect(screen.getByTestId('page-access-bindings')).toBeTruthy());
    reopen(false);
    let release: (value: unknown) => void = () => undefined;
    api.summary.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    reopen(true);
    expect(screen.queryByTestId('page-access-bindings')).toBeNull();
    await act(async () => release({ status: 200, json: async () => summary() }));
    await waitFor(() => expect(screen.getByTestId('page-access-bindings')).toBeTruthy());
    cleanup();

    // The policy is read alongside the summary, and counts only under model authority.
    for (const answer of [respond(200, LEGACY), respond(500, {})]) {
      api.summary.mockImplementationOnce(() => answer);
      renderPanel();
      await waitFor(() => expect(api.summary).toHaveBeenCalled());
      await act(async () => undefined);
      expect(screen.queryByTestId('page-access-bindings')).toBeNull();
      cleanup();
    }

    // A policy refused for legacy authority reads as legacy: no bindings and no error.
    api.policy.mockImplementationOnce(() => respond(409, { error: { code: 'POLICY_MODEL_REQUIRED' } }));
    renderPanel();
    await ready();
    await act(async () => undefined);
    expect(screen.queryByTestId('page-access-bindings')).toBeNull();
    expect(screen.queryByText(m['edit.page_access.load_failed']())).toBeNull();
    cleanup();

    // A refused policy read leaves nothing of an earlier cycle on screen.
    const { reopen: again } = renderPanel();
    await waitFor(() => expect(screen.getByTestId('page-access-bindings')).toBeTruthy());
    again(false);
    api.policy.mockImplementationOnce(() => respond(403, { error: { code: 'PAGE_NOT_GRANTED' } }));
    again(true);
    await waitFor(() => expect(screen.getByText(m['edit.page_access.load_failed']())).toBeTruthy());
    expect(screen.queryByTestId('page-access-bindings')).toBeNull();
  });
});

describe('U-4/Q-4: Sheet/drawer と panel を組み合わせ、Esc/外側クリック/drawer 閉鎖/forceClose で draft と確認だけを破棄し、未確定要求は同じ actor/page の再表示から結果確認可能。drawer の panel は model のときだけ表示', () => {
  const openSheet = async () => {
    fireEvent.click(screen.getByRole('button', { name: m['edit.page_access.open']() }));
    await ready();
  };

  function SheetHost({ forceClose }: { forceClose: boolean }) {
    return <PagePermissionSheet pageId="page1" pagePath="/docs" forceClose={forceClose} />;
  }

  it('drops the draft on Esc and on a forced close, keeps a sent request checkable, and renders outside the page content', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { rerender } = render(
      <QueryClientProvider client={client}>
        <div className={CONTENT_BOUNDARY_CLASS} data-testid="content" />
        <SheetHost forceClose={false} />
      </QueryClientProvider>,
    );
    await openSheet();
    const sheet = screen.getByTestId('page-permission-sheet');
    expect(screen.getByTestId('content').contains(sheet)).toBe(false);
    expect(sheet.closest(`.${CONTENT_BOUNDARY_CLASS}`)).toBeNull();

    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.create_own']() }));
    api.put.mockImplementationOnce(() => respond(202, { operationId: id('9'), outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' }));
    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(screen.getByTestId('page-access-held-operation')).toBeTruthy());

    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('page-permission-sheet')).toBeNull());
    await openSheet();
    expect(screen.queryByRole('button', { name: m['edit.page_access.save']() })).toBeNull();
    expect(screen.getByTestId('page-access-held-operation')).toBeTruthy();

    rerender(
      <QueryClientProvider client={client}>
        <div className={CONTENT_BOUNDARY_CLASS} data-testid="content" />
        <SheetHost forceClose={true} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.queryByTestId('page-permission-sheet')).toBeNull());
    expect(getPageAccessOperationStore(client).heldFor('u1', 'page1')).toHaveLength(1);

    // Another actor sees nothing of it.
    useAuth.mockReturnValue({ user: { id: 'someone-else' }, isAuthenticated: true });
    rerender(
      <QueryClientProvider client={client}>
        <SheetHost forceClose={false} />
      </QueryClientProvider>,
    );
    await openSheet();
    expect(screen.queryByTestId('page-access-held-operation')).toBeNull();
  });

  function DrawerHost({ authorityMode }: { authorityMode: 'legacy' | 'model' | null }) {
    const [open, setOpen] = useState(false);
    return <PageSettingsDrawer pageId="page1" pagePath="/docs" authorityMode={authorityMode} open={open} onOpenChange={setOpen} />;
  }
  const renderDrawer = (authorityMode: 'legacy' | 'model' | null) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <DrawerHost authorityMode={authorityMode} />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: m['edit.page_settings']() }));
  };

  it.each(['legacy', null] as const)('renders no access panel in the drawer under %s authority and reads nothing for it', async (mode) => {
    renderDrawer(mode);
    await waitFor(() => expect(screen.getByText(m['edit.page_settings_description']())).toBeTruthy());
    await act(async () => undefined);
    expect(screen.queryByText(m['edit.page_access.title']())).toBeNull();
    expect(screen.queryByTestId('page-permission-panel')).toBeNull();
    expect(api.summary).not.toHaveBeenCalled();
    expect(api.policy).not.toHaveBeenCalled();
  });

  it('closes the drawer the same way under model authority, dropping the panel with it', async () => {
    renderDrawer('model');
    await ready();
    expect(screen.getByText(m['edit.page_access.title']())).toBeTruthy();
    expect(await screen.findByRole('button', { name: m['edit.page_access.create_own']() })).toBeTruthy();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByTestId('page-permission-panel')).toBeNull());
  });
});

describe('ユーザーの binding は policy read が返した名前で示し、名前のない ID は不明なユーザーとして残す', () => {
  it('names users from the policy read and keeps an unknown id visible and editable', async () => {
    api.summary.mockImplementation(() => respond(200, summary({ policyState: 'explicit', inheritedFrom: null })));
    api.policy.mockImplementation(() =>
      respond(
        200,
        explicitPolicy({
          bindings: [
            { principalType: 'user', principalId: id('1'), level: 'manage' },
            { principalType: 'user', principalId: id('2'), level: 'read' },
          ],
          userNames: { [id('2')]: { name: 'Ken', username: 'ken' } },
        }),
      ),
    );
    renderPanel();
    await ready();
    const list = await screen.findByTestId('page-access-bindings');
    await within(list).findByText(`${m['edit.page_access.principal_user']()} Ken (@ken)`);
    expect(within(list).getByText(`${m['edit.page_access.principal_user']()} ${m['user_picker.unknown_user']({ id: id('1') })}`)).toBeTruthy();
    expect(api.admin).not.toHaveBeenCalled();
    expect(api.adminRoles).not.toHaveBeenCalled();
    // The names come with the policy read; nothing is looked up in the member directory.
    expect(api.users).not.toHaveBeenCalled();

    // Editing keeps the unknown user's row, by id, and lets it be removed or chosen again.
    fireEvent.click(button(m['edit.page_access.edit_own']()));
    const rows = screen.getAllByTestId('page-access-row');
    expect(rows[0]).toHaveTextContent(m['user_picker.unknown_user']({ id: id('1') }));
    expect(within(rows[1]).getByText('Ken')).toBeTruthy();
    // A user already in the policy is marked in the results and cannot be added twice.
    fireEvent.click(within(rows[0]).getByRole('button', { name: m['user_picker.change']() }));
    fireEvent.change(within(rows[0]).getByLabelText(m['user_picker.search_label']()), { target: { value: 'k' } });
    const results = await screen.findByRole('listbox', { name: m['user_picker.results']() });
    expect(within(results).getByRole('option', { name: /Ken/ })).toHaveAttribute('aria-disabled', 'true');
    fireEvent.click(within(rows[0]).getByRole('button', { name: m['edit.page_access.remove_row']() }));
    expect(screen.getAllByTestId('page-access-row')).toHaveLength(1);
  });
});

describe('the top page follows the wiki-wide default and holds no policy of its own', () => {
  // The top page's policy never changes from here, so even its manager is told changePolicy false.
  const rootSummary = (overrides: Record<string, unknown> = {}) =>
    summary({ ownPolicyAllowed: false, operations: { ...ALL_OPERATIONS, changePolicy: false }, ...overrides });
  const followsDefault = () => m['edit.page_access.root_follows_default']();
  const editDefault = () => m['edit.page_access.root_edit_default']();

  it('shows the default entries read-only, with no own-policy action, and links only an administrator to the default', async () => {
    api.summary.mockImplementation(() => respond(200, rootSummary()));
    api.policy.mockImplementation(() => respond(200, inheritedPolicy()));
    renderPanel();
    await waitFor(() => expect(screen.getByTestId('page-access-bindings')).toBeTruthy());
    expect(screen.getByText(followsDefault())).toBeTruthy();
    expect(screen.queryByText(m['edit.page_access.state_inherited']())).toBeNull();
    expect(within(screen.getByTestId('page-access-bindings')).getByText(levelLabel('manage'))).toBeTruthy();
    expect(screen.queryByRole('button', { name: m['edit.page_access.create_own']() })).toBeNull();
    expect(screen.queryByRole('button', { name: m['edit.page_access.save']() })).toBeNull();
    expect(screen.queryByText(editDefault())).toBeNull();
    cleanup();

    useAuth.mockReturnValue({ user: { id: 'u1', admin: true }, isAuthenticated: true });
    renderPanel();
    await waitFor(() => expect(screen.getByTestId('page-access-bindings')).toBeTruthy());
    expect(screen.getByText(editDefault()).closest('a')?.getAttribute('href')).toBe('/admin/access');
    expect(screen.queryByRole('button', { name: m['edit.page_access.create_own']() })).toBeNull();
  });

  // The pages-below region follows `canManage`, never `operations.changePolicy`: a manager the summary says cannot
  // change the policy (as on the top page) still reads it. The top page itself is not a portal path, so it is shown
  // on a portal here.
  it('lists the pages below to a manager whose summary says the policy cannot change', async () => {
    const top = summary({ operations: { ...ALL_OPERATIONS, changePolicy: false } });
    api.summary.mockImplementation(() => respond(200, top));
    api.affected.mockImplementation(() =>
      respond(200, {
        affected: { pages: [{ pageId: id('1'), path: '/a' }], total: 1, hiddenCount: 0 },
        ownPolicy: { pages: [], total: 0, hiddenCount: 0 },
        limit: 50,
        truncated: false,
      }),
    );
    renderPanel({ pagePath: '/hr/' });
    const list = await screen.findByTestId('page-access-affected-pages');
    expect(within(list).getByRole('link').getAttribute('href')).toBe('/a');
    expect(api.affected).toHaveBeenCalledWith({ param: { pageId: 'page1' } });
  });

  it('tells a reader who cannot manage that the page follows the default, and shows them its entries', async () => {
    api.summary.mockImplementation(() =>
      respond(
        200,
        rootSummary({
          canManage: false,
          accountLevel: 'read',
          effectiveLevel: 'read',
          operations: { ...ALL_OPERATIONS, addComment: false, editContent: false, revertRevision: false, writeAttachments: false, changePolicy: false },
        }),
      ),
    );
    renderPanel();
    await waitFor(() => expect(screen.getByText(followsDefault())).toBeTruthy());
    await waitFor(() => expect(screen.getByTestId('page-access-bindings')).toBeTruthy());
    expect(screen.queryByText(editDefault())).toBeNull();
  });

  it('keeps the own-policy actions on an ordinary page', async () => {
    renderPanel();
    await ready();
    expect(await screen.findByRole('button', { name: m['edit.page_access.create_own']() })).toBeTruthy();
    expect(screen.getByText(m['edit.page_access.state_inherited']())).toBeTruthy();
    expect(screen.queryByText(followsDefault())).toBeNull();
    cleanup();

    api.summary.mockImplementation(() => respond(200, summary({ policyState: 'explicit', inheritedFrom: null })));
    api.policy.mockImplementation(() => respond(200, explicitPolicy()));
    renderPanel();
    expect(await screen.findByRole('button', { name: m['edit.page_access.edit_own']() })).toBeTruthy();
    expect(screen.getByRole('button', { name: m['edit.page_access.revert']() })).toBeTruthy();
  });

  it('explains a ROOT_PAGE_FOLLOWS_DEFAULT refusal and drops the draft', async () => {
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.create_own']() }));
    api.put.mockImplementationOnce(() => respond(409, { error: { code: 'ROOT_PAGE_FOLLOWS_DEFAULT', message: 'x' } }));
    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(screen.getByText(m['edit.page_access.root_refused']())).toBeTruthy());
    expect(screen.queryByRole('button', { name: m['edit.page_access.save']() })).toBeNull();
  });
});

describe('a refusal because something else is in the way, or because a page cannot be verified', () => {
  const save = async () => {
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.create_own']() }));
    fireEvent.click(button(m['edit.page_access.save']()));
  };

  it('says another operation was in the way after a CONFLICT, holds nothing, and sends again on the next save', async () => {
    api.put.mockImplementationOnce(() => respond(409, { error: { code: 'CONFLICT', message: 'x' } }));
    api.put.mockImplementationOnce(() => respond(200, SUCCESS));
    await save();
    await waitFor(() => expect(screen.getByText(m['edit.page_access.conflict']())).toBeTruthy());

    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(screen.getByText(m['edit.page_access.saved']())).toBeTruthy());
    expect(api.put).toHaveBeenCalledTimes(2);
    expect(keyOf(api.put, 1)).not.toBe(keyOf(api.put, 0));
  });

  it('asks to have an administrator check the recovery listing after POLICY_UNUSABLE', async () => {
    api.put.mockImplementationOnce(() => respond(409, { error: { code: 'POLICY_UNUSABLE', message: 'x' } }));
    await save();
    await waitFor(() => expect(screen.getByText(m['edit.page_access.unusable']())).toBeTruthy());
  });
});

describe('everyone has its own level field above the role and user rows; none means the policy leaves everyone out', () => {
  const explicitWith = (bindings: unknown[]) => {
    api.summary.mockImplementation(() => respond(200, summary({ policyState: 'explicit', inheritedFrom: null })));
    api.policy.mockImplementation(() => respond(200, explicitPolicy({ bindings })));
  };
  const rows = () => screen.getAllByTestId('page-access-row');
  const levelOf = (row: HTMLElement) => combobox(m['edit.page_access.level'](), row);
  const everyone = () => screen.getByRole('group', { name: m['edit.page_access.everyone_level_label']() });
  const everyoneAt = (level: string) => within(everyone()).getByRole('radio', { name: levelLabel(level) });

  it('sets everyone apart as buttons from none to manage, not a removable row, and leaves the other rows as they were', async () => {
    explicitWith([
      { principalType: 'user', principalId: id('2'), level: 'read' },
      { principalType: 'role', principalId: EVERYONE, level: 'comment' },
    ]);
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.edit_own']() }));
    const [other] = rows();
    expect(rows()).toHaveLength(1);
    expect(within(everyone()).queryByRole('button', { name: m['edit.page_access.remove_row']() })).toBeNull();
    expect(
      within(everyone())
        .getAllByRole('radio')
        .map((radio) => radio.closest('label')?.textContent),
    ).toEqual(['none', 'read', 'comment', 'edit', 'manage'].map(levelLabel));
    expect(everyoneAt('comment')).toBeChecked();
    expect(within(other).getByRole('button', { name: m['edit.page_access.remove_row']() })).toBeTruthy();
    expect(levelOf(other).textContent).toBe(levelLabel('read'));

    fireEvent.click(everyoneAt('edit'));
    api.put.mockImplementation(() => respond(200, SUCCESS));
    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    expect(callArg(api.put, 0).json.bindings).toEqual([
      { principalType: 'role', principalId: EVERYONE, level: 'edit' },
      { principalType: 'user', principalId: id('2'), level: 'read' },
    ]);
  });

  it('shows a policy without everyone as everyone: none, and saves none by leaving everyone out', async () => {
    explicitWith([{ principalType: 'user', principalId: id('2'), level: 'manage' }]);
    renderPanel();
    await ready();
    const list = await screen.findByTestId('page-access-bindings');
    // Everyone is shown apart, above the role and user rows, as the editor sets it.
    expect(within(list).getByTestId('page-access-everyone')).toHaveTextContent(`${m['edit.page_access.everyone_level_label']()}${levelLabel('none')}`);
    expect(within(list).getAllByRole('listitem')).toHaveLength(1);
    expect(within(list).getByRole('listitem')).toHaveTextContent(levelLabel('manage'));
    expect(within(list).queryByText(m['edit.page_access.principal_everyone']())).toBeNull();
    fireEvent.click(button(m['edit.page_access.edit_own']()));
    expect(everyoneAt('none')).toBeChecked();

    // Bindings are indexed as sent: with everyone left out, index 1 is the role row (the second row on screen).
    fireEvent.click(button(m['edit.page_access.add_role']()));
    // A Role row offers the Roles the manager belongs to, by name.
    await rolesLoaded();
    pick(roleTrigger(), WRITERS.name);
    api.put.mockImplementationOnce(() =>
      respond(400, { error: { code: 'VALIDATION_ERROR', message: 'x', details: { bindingErrors: [{ index: 1, code: 'inactive-principal' }] } } }),
    );
    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    expect(callArg(api.put, 0).json.bindings).toEqual([
      { principalType: 'user', principalId: id('2'), level: 'manage' },
      { principalType: 'role', principalId: id('3'), level: 'read' },
    ]);
    const error = m['edit.page_access.binding_error']({ code: 'inactive-principal' });
    // The refusal is read and rendered after the request goes out, so wait for it rather than reading at once.
    await waitFor(() => expect(within(rows()[1]).getByText(error)).toBeTruthy());
    expect(within(rows()[0]).queryByText(error)).toBeNull();

    // An edit after the refusal drops its errors: they are indexed by the bindings that were sent, not by the rows now.
    fireEvent.click(within(rows()[0]).getByRole('button', { name: m['edit.page_access.remove_row']() }));
    fireEvent.click(button(m['edit.page_access.add_user']()));
    expect(screen.queryByText(error)).toBeNull();
  });

  it('drops the errors of a refused save when the edit is discarded and started again', async () => {
    explicitWith([{ principalType: 'user', principalId: id('2'), level: 'manage' }]);
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.edit_own']() }));
    api.put.mockImplementationOnce(() =>
      respond(400, { error: { code: 'VALIDATION_ERROR', message: 'x', details: { bindingErrors: [{ index: 0, code: 'inactive-principal' }] } } }),
    );
    fireEvent.click(button(m['edit.page_access.save']()));
    const error = m['edit.page_access.binding_error']({ code: 'inactive-principal' });
    expect(await screen.findByText(error)).toBeTruthy();

    fireEvent.click(button(m['edit.page_access.discard']()));
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.edit_own']() }));
    expect(screen.queryByText(error)).toBeNull();
  });

  it('keeps an empty policy from being saved, with a note, until a row grants something', async () => {
    explicitWith([{ principalType: 'user', principalId: id('2'), level: 'manage' }]);
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.edit_own']() }));
    fireEvent.click(within(rows()[0]).getByRole('button', { name: m['edit.page_access.remove_row']() }));
    expect((button(m['edit.page_access.save']()) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(m['edit.page_access.empty_policy_note']())).toBeTruthy();

    fireEvent.click(everyoneAt('read'));
    expect((button(m['edit.page_access.save']()) as HTMLButtonElement).disabled).toBe(false);
    expect(screen.queryByText(m['edit.page_access.empty_policy_note']())).toBeNull();
  });
});

describe('the access sheet is wide enough for a row, and roles are chosen by name', () => {
  const explicitWith = (bindings: unknown[], roleNames: Record<string, string> = {}) => {
    api.summary.mockImplementation(() => respond(200, summary({ policyState: 'explicit', inheritedFrom: null })));
    api.policy.mockImplementation(() => respond(200, explicitPolicy({ bindings, roleNames })));
  };
  const rows = () => screen.getAllByTestId('page-access-row');
  const OUTSIDER = id('6');
  const GONE = id('7');

  it('opens the page header sheet full width on a phone and wider than the default sheet from sm up', async () => {
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <PagePermissionSheet pageId="page1" pagePath="/docs" />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: m['edit.page_access.open']() }));
    await ready();
    const sheet = screen.getByTestId('page-permission-sheet');
    expect(sheet).toHaveClass('w-full', 'sm:max-w-2xl');
    expect(sheet).not.toHaveClass('max-w-sm', 'sm:max-w-md');
  });

  it("offers a new role row the manager's own roles by name as /me/roles serves them, and does not offer a role already listed twice", async () => {
    explicitWith([
      { principalType: 'user', principalId: id('2'), level: 'manage' },
      { principalType: 'role', principalId: WRITERS.id, level: 'read' },
    ]);
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.edit_own']() }));
    fireEvent.click(button(m['edit.page_access.add_role']()));
    await rolesLoaded(rows()[2]);
    const select = roleTrigger(rows()[2]);
    expect(select.textContent).toBe(m['edit.page_access.role_placeholder']());
    expect(optionsOf(select)).toEqual([
      ['Writers', true],
      ['Editors', false],
    ]);
    // The row already bound to Writers chooses among the same roles, with its own one selected.
    expect(roleTrigger(rows()[1]).textContent).toBe(WRITERS.name);
    expect(optionsOf(roleTrigger(rows()[1]))).toEqual([
      ['Writers', false],
      ['Editors', false],
    ]);

    pick(select, 'Editors');
    api.put.mockImplementation(() => respond(200, SUCCESS));
    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    expect(callArg(api.put, 0).json.bindings).toContainEqual({ principalType: 'role', principalId: id('5'), level: 'read' });
    expect(api.admin).not.toHaveBeenCalled();
    expect(api.adminRoles).not.toHaveBeenCalled();
  });

  it('says so when the manager belongs to no role', async () => {
    api.myRoles.mockImplementation(() => respond(200, { roles: [] }));
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.create_own']() }));
    fireEvent.click(button(m['edit.page_access.add_role']()));
    await waitFor(() => expect(roleTrigger()).toHaveTextContent(m['edit.page_access.no_own_roles']()));
    expect(roleTrigger()).toBeDisabled();
  });

  it('keeps a bound role the manager is not in by its name, and an unnamed one as an unknown role, both with an editable level and removable', async () => {
    explicitWith(
      [
        { principalType: 'user', principalId: id('2'), level: 'manage' },
        { principalType: 'role', principalId: OUTSIDER, level: 'comment' },
        { principalType: 'role', principalId: GONE, level: 'read' },
      ],
      { [OUTSIDER]: 'Auditors' },
    );
    renderPanel();
    await ready();
    const list = await screen.findByTestId('page-access-bindings');
    expect(list).toHaveTextContent(`${m['edit.page_access.principal_role']()} Auditors`);
    expect(list).toHaveTextContent(m['edit.page_access.role_unknown']({ id: GONE }));

    fireEvent.click(button(m['edit.page_access.edit_own']()));
    await waitFor(() => expect(within(rows()[1]).getByTestId('page-access-fixed-target')).toHaveTextContent('Auditors'));
    const [, outsider, gone] = rows();
    expect(within(outsider).queryByLabelText(m['edit.page_access.principal_id']())).toBeNull();
    expect(within(gone).getByTestId('page-access-fixed-target')).toHaveTextContent(m['edit.page_access.role_unknown']({ id: GONE }));

    pick(combobox(m['edit.page_access.level'](), outsider), levelLabel('edit'));
    fireEvent.click(within(gone).getByRole('button', { name: m['edit.page_access.remove_row']() }));
    api.put.mockImplementation(() => respond(200, SUCCESS));
    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    expect(callArg(api.put, 0).json.bindings).toEqual([
      { principalType: 'user', principalId: id('2'), level: 'manage' },
      { principalType: 'role', principalId: OUTSIDER, level: 'edit' },
    ]);
  });

  it('offers an administrator every active role from the admin role list, never everyone, and not only their own', async () => {
    useAuth.mockReturnValue({ user: { id: 'u1', admin: true }, isAuthenticated: true });
    explicitWith([
      { principalType: 'user', principalId: id('2'), level: 'manage' },
      { principalType: 'role', principalId: WRITERS.id, level: 'read' },
    ]);
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.edit_own']() }));
    fireEvent.click(button(m['edit.page_access.add_role']()));
    await rolesLoaded(rows()[2]);
    expect(optionsOf(roleTrigger(rows()[2]))).toEqual([
      ['Writers', true],
      ['Editors', false],
      ['Auditors', false],
    ]);
    expect(api.adminRoles).toHaveBeenCalledWith({ query: { after: undefined, limit: '200' } });
    expect(api.myRoles).not.toHaveBeenCalled();

    pick(roleTrigger(rows()[2]), 'Auditors');
    api.put.mockImplementation(() => respond(200, SUCCESS));
    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    expect(callArg(api.put, 0).json.bindings).toContainEqual({ principalType: 'role', principalId: OUTSIDER, level: 'read' });
  });

  it('lets an administrator move a bound role they are not in, or an unknown one, to another role', async () => {
    useAuth.mockReturnValue({ user: { id: 'u1', admin: true }, isAuthenticated: true });
    explicitWith(
      [
        { principalType: 'user', principalId: id('2'), level: 'manage' },
        { principalType: 'role', principalId: OUTSIDER, level: 'comment' },
        { principalType: 'role', principalId: GONE, level: 'read' },
      ],
      { [OUTSIDER]: 'Auditors' },
    );
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.edit_own']() }));
    await rolesLoaded(rows()[1]);
    const [, outsider, gone] = rows();
    expect(within(outsider).queryByTestId('page-access-fixed-target')).toBeNull();
    expect(within(gone).queryByTestId('page-access-fixed-target')).toBeNull();
    expect(roleTrigger(outsider).textContent).toBe('Auditors');
    expect(roleTrigger(gone).textContent).toBe(m['edit.page_access.role_unknown']({ id: GONE }));

    pick(roleTrigger(outsider), 'Editors');
    pick(roleTrigger(gone), 'Writers');
    api.put.mockImplementation(() => respond(200, SUCCESS));
    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    expect(callArg(api.put, 0).json.bindings).toEqual([
      { principalType: 'user', principalId: id('2'), level: 'manage' },
      { principalType: 'role', principalId: id('5'), level: 'comment' },
      { principalType: 'role', principalId: WRITERS.id, level: 'read' },
    ]);
  });

  it('names the roles of the removal preview from the policy read too', async () => {
    api.summary.mockImplementation(() => respond(200, summary({ policyState: 'explicit', inheritedFrom: null })));
    api.policy.mockImplementation(() =>
      respond(
        200,
        explicitPolicy({
          roleNames: { [OUTSIDER]: 'Auditors' },
          inheritedPolicy: {
            policyId: ROOT_POLICY,
            headRevision: ROOT_HEAD,
            authorizationEpoch: 1,
            inheritedFrom: { kind: 'root', path: null },
            bindings: [
              { principalType: 'role', principalId: EVERYONE, level: 'read' },
              { principalType: 'role', principalId: OUTSIDER, level: 'edit' },
            ],
          },
        }),
      ),
    );
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.revert']() }));
    expect(screen.getByTestId('page-access-removal-preview')).toHaveTextContent(`${m['edit.page_access.principal_role']()} Auditors`);
  });

  it('offers discarding the edit as a small text link under Save', async () => {
    renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.create_own']() }));
    const save = button(m['edit.page_access.save']());
    const discard = button(m['edit.page_access.discard']());
    // A plain text button, not one of the outlined buttons, directly after Save in the same column.
    expect(discard).not.toHaveAttribute('data-slot', 'button');
    expect(discard).toHaveClass('text-xs');
    expect(save.nextElementSibling).toBe(discard);
    expect(save.parentElement).toHaveClass('flex-col');

    fireEvent.click(discard);
    expect(screen.queryByRole('button', { name: m['edit.page_access.save']() })).toBeNull();
    expect(button(m['edit.page_access.create_own']())).toBeTruthy();
  });
});

describe('a portal lists the Pages below that follow its settings; a normal page lists none', () => {
  const group = (pages: { pageId: string; path: string }[], total: number, hiddenCount = 0) => ({ pages, total, hiddenCount });

  it('starts reading the pages below as soon as the summary says the caller manages the portal, before the policy settles', async () => {
    api.policy.mockImplementationOnce(() => new Promise(() => undefined));
    api.affected.mockImplementation(() =>
      respond(200, { affected: group([{ pageId: id('1'), path: '/hr/2026/07/01' }], 1), ownPolicy: group([], 0), limit: 50, truncated: false }),
    );
    renderPanel({ pagePath: '/hr/' });
    const list = await screen.findByTestId('page-access-affected-pages');
    expect(screen.queryByTestId('page-access-bindings')).toBeNull();
    // A date path reads as page lists show it: the date run as the name, the folder before it apart.
    const link = within(list).getByRole('link');
    expect(link).toHaveTextContent('2026/07/01');
    expect(link).toHaveTextContent('/hr/');
  });

  it('says the settings reach the pages below and lists them with counts, the own-policy Pages apart', async () => {
    api.affected.mockImplementation(() =>
      respond(200, {
        affected: group(
          [
            { pageId: id('1'), path: '/hr/a' },
            { pageId: id('2'), path: '/hr/b' },
          ],
          5,
          1,
        ),
        ownPolicy: group([{ pageId: id('3'), path: '/hr/secret' }], 1),
        limit: 50,
        truncated: false,
      }),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <PagePermissionSheet pageId="page1" pagePath="/hr/" />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: m['edit.page_access.open']() }));
    expect(await screen.findByText(m['edit.page_access.description_portal']())).toBeTruthy();

    const list = await screen.findByTestId('page-access-affected-pages');
    expect(within(list).getByText(m['edit.page_access.affected_title']({ count: 5 }))).toBeTruthy();
    expect(
      within(list)
        .getAllByRole('link')
        .map((link) => link.getAttribute('href')),
    ).toEqual(['/hr/a', '/hr/b']);
    expect(within(list).getByText(m['edit.page_access.affected_more']({ count: 2 }))).toBeTruthy();
    expect(within(list).getByText(m['edit.page_access.affected_hidden']({ count: 1 }))).toBeTruthy();
    const own = screen.getByTestId('page-access-own-policy-pages');
    expect(within(own).getByText(m['edit.page_access.own_policy_title']({ count: 1 }))).toBeTruthy();
    expect(within(own).getByRole('link').getAttribute('href')).toBe('/hr/secret');
    expect(api.affected).toHaveBeenCalledWith({ param: { pageId: 'page1' } });
    expect(screen.getByRole('button', { name: m['edit.page_access.create_own_portal']() })).toBeTruthy();
  });

  it('lists the pages below after the settings, behind a separator, in a height-capped list', async () => {
    api.affected.mockImplementation(() =>
      respond(200, {
        affected: group([{ pageId: id('1'), path: '/hr/a/very/long/path' }], 1),
        ownPolicy: group([{ pageId: id('3'), path: '/hr/secret' }], 1),
        limit: 50,
        truncated: false,
      }),
    );
    renderPanel({ pagePath: '/hr/' });
    const list = await screen.findByTestId('page-access-affected-pages');
    const follows = (earlier: Node, later: Node) => expect(earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // The read-only settings and the action that opens the editor come first.
    const create = button(m['edit.page_access.create_own_portal']());
    follows(screen.getByTestId('page-access-bindings'), list);
    follows(create, list);
    follows(list, screen.getByTestId('page-access-own-policy-pages'));
    expect(screen.getByTestId('page-access-affected')).toHaveClass('border-t');
    expect(within(list).getByRole('list')).toHaveClass('max-h-60', 'overflow-y-auto');
    expect(within(list).getByRole('link')).toHaveAttribute('title', '/hr/a/very/long/path');

    // The editor, with its Save, stays above the list while it is open.
    fireEvent.click(create);
    follows(button(m['edit.page_access.save']()), screen.getByTestId('page-access-affected-pages'));
    follows(screen.getByTestId('everyone-level'), screen.getByTestId('page-access-affected-pages'));
  });

  it('says so when nothing below follows the settings', async () => {
    api.affected.mockImplementation(() => respond(200, { affected: group([], 0), ownPolicy: group([], 0), limit: 50, truncated: false }));
    renderPanel({ pagePath: '/hr/' });
    expect(await screen.findByText(m['edit.page_access.affected_none']())).toBeTruthy();
    expect(screen.queryByTestId('page-access-own-policy-pages')).toBeNull();
  });

  it('keeps the page wording and reads no list on a normal page, the top page, or for a reader who cannot manage', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={client}>
        <PagePermissionSheet pageId="page1" pagePath="/hr/a" />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: m['edit.page_access.open']() }));
    expect(await screen.findByText(m['edit.page_access.description']())).toBeTruthy();
    await screen.findByRole('button', { name: m['edit.page_access.create_own']() });
    cleanup();

    renderPanel({ pagePath: '/' });
    await ready();
    await waitFor(() => expect(api.policy).toHaveBeenCalled());
    cleanup();

    api.summary.mockImplementation(() => respond(200, summary({ effectiveLevel: 'read', canManage: false })));
    renderPanel({ pagePath: '/hr/' });
    await ready();
    expect(screen.queryByTestId('page-access-affected')).toBeNull();
    expect(api.affected).not.toHaveBeenCalled();
  });
});

describe('a reader who cannot manage sees who has access, read-only', () => {
  const readerSummary = (overrides: Record<string, unknown> = {}) => summary({ canManage: false, effectiveLevel: 'read', ...overrides });
  /** What the policy read gives a reader: the reader view, with no edit revision, no removal target, and only the bound principals named. */
  const asReader = ({ expectedRevision: _revision, inheritedPolicy: _target, ...policy }: Record<string, unknown>) => ({ ...policy, view: 'reader' });
  const readerExplicit = () =>
    asReader(
      explicitPolicy({
        bindings: [
          { principalType: 'user', principalId: id('1'), level: 'manage' },
          { principalType: 'role', principalId: WRITERS.id, level: 'edit' },
        ],
        roleNames: { [WRITERS.id]: WRITERS.name },
        userNames: { [id('1')]: { name: 'Aki', username: 'aki' } },
      }),
    );
  const editControls = () =>
    [
      m['edit.page_access.create_own'](),
      m['edit.page_access.create_own_portal'](),
      m['edit.page_access.edit_own'](),
      m['edit.page_access.revert'](),
      m['edit.page_access.save'](),
    ].filter((name) => screen.queryByRole('button', { name }) !== null);

  it("lists a page's own bindings by name under the access heading, with no edit, revert or affected-pages section", async () => {
    api.summary.mockImplementation(() => respond(200, readerSummary({ policyState: 'explicit', inheritedFrom: null })));
    api.policy.mockImplementation(() => respond(200, readerExplicit()));
    renderPanel({ pagePath: '/hr/' });
    const list = await screen.findByTestId('page-access-bindings');
    expect(screen.getByRole('heading', { name: m['edit.page_access.settings_heading']() })).toBeTruthy();
    expect(within(list).getByText(/Aki/)).toBeTruthy();
    expect(within(list).getByText(new RegExp(WRITERS.name))).toBeTruthy();
    expect(within(list).getByText(levelLabel('edit'))).toBeTruthy();
    expect(editControls()).toEqual([]);
    expect(screen.queryByText(m['edit.page_access.revert_preview_unavailable']())).toBeNull();
    expect(screen.queryByTestId('page-access-affected')).toBeNull();
    expect(api.affected).not.toHaveBeenCalled();
    expect(api.myRoles).not.toHaveBeenCalled();
    expect(api.adminRoles).not.toHaveBeenCalled();
  });

  it('lists an inherited policy read-only too', async () => {
    api.summary.mockImplementation(() => respond(200, readerSummary()));
    api.policy.mockImplementation(() => respond(200, asReader(inheritedPolicy())));
    renderPanel();
    const list = await screen.findByTestId('page-access-bindings');
    expect(within(list).getByText(levelLabel('manage'))).toBeTruthy();
    expect(editControls()).toEqual([]);
  });

  it('shows everyone apart, above the role and user rows, as the editor sets it', async () => {
    api.summary.mockImplementation(() => respond(200, readerSummary({ policyState: 'explicit', inheritedFrom: null })));
    api.policy.mockImplementation(() =>
      respond(
        200,
        asReader(
          explicitPolicy({
            bindings: [
              { principalType: 'role', principalId: WRITERS.id, level: 'edit' },
              { principalType: 'role', principalId: EVERYONE, level: 'comment' },
            ],
            roleNames: { [WRITERS.id]: WRITERS.name },
          }),
        ),
      ),
    );
    renderPanel();
    const list = await screen.findByTestId('page-access-bindings');
    const everyone = within(list).getByTestId('page-access-everyone');
    expect(everyone).toHaveTextContent(`${m['edit.page_access.everyone_level_label']()}${levelLabel('comment')}`);
    const heading = within(list).getByRole('heading', { name: m['edit.page_access.individual_heading']() });
    expect(everyone.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveTextContent(`${WRITERS.name}${levelLabel('edit')}`);
    expect(within(list).queryByText(m['edit.page_access.principal_everyone']())).toBeNull();
  });

  it('shows the link holder apart, below the role and user rows', async () => {
    api.summary.mockImplementation(() => respond(200, readerSummary({ policyState: 'explicit', inheritedFrom: null })));
    api.policy.mockImplementation(() =>
      respond(
        200,
        asReader(
          explicitPolicy({
            bindings: [
              { principalType: 'linkClaimant', principalId: id('9'), level: 'read' },
              { principalType: 'role', principalId: WRITERS.id, level: 'edit' },
            ],
            roleNames: { [WRITERS.id]: WRITERS.name },
          }),
        ),
      ),
    );
    renderPanel();
    const list = await screen.findByTestId('page-access-bindings');
    const linkHolder = within(list).getByTestId('page-access-link-holder');
    expect(linkHolder).toHaveTextContent(`${m['edit.page_access.principal_link_holder']()}${levelLabel('read')}`);
    const items = within(list).getAllByRole('listitem');
    expect(items).toHaveLength(1);
    expect(items[0].compareDocumentPosition(linkHolder) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('says no role or user has its own access when only everyone is bound', async () => {
    api.summary.mockImplementation(() => respond(200, readerSummary()));
    api.policy.mockImplementation(() => respond(200, asReader(inheritedPolicy())));
    renderPanel();
    const list = await screen.findByTestId('page-access-bindings');
    expect(within(list).getByTestId('page-access-everyone')).toHaveTextContent(levelLabel('manage'));
    expect(within(list).getByText(m['edit.page_access.individual_none']())).toBeTruthy();
    expect(within(list).queryAllByRole('listitem')).toHaveLength(0);
  });
});

describe('link share of a link-shared Page', () => {
  it('shows the link, claimant count and list, revoke and rotate', async () => {
    const shared = explicitPolicy({
      bindings: [
        { principalType: 'user', principalId: id('1'), level: 'manage' },
        { principalType: 'linkClaimant', principalId: '*', level: 'read' },
      ],
    });
    api.summary.mockImplementation(() => respond(200, summary({ policyState: 'explicit', linkClaimantEnabled: true })));
    api.policy.mockImplementation(() => respond(200, shared));
    api.linkKey.mockImplementationOnce(() => respond(200, { accessKey: 'old-key' })).mockImplementation(() => respond(200, { accessKey: 'new-key' }));
    api.linkRegenerate.mockImplementation(() => respond(200, { accessKey: 'new-key' }));
    api.claimants.mockImplementation(() =>
      respond(200, { claimantCount: 103, claimants: [{ userId: id('2'), username: 'ken', name: 'Ken' }], claimantsTruncated: true }),
    );
    api.revoke.mockImplementation(() => respond(409, { error: { code: 'AUTHORIZATION_OPERATION_IN_PROGRESS', message: 'x' } }));
    const urlOf = (key: string) => `${window.location.origin}/page1?access=${key}`;
    renderPanel();

    await screen.findByDisplayValue(urlOf('old-key'));
    await screen.findByText(m['edit.page_access.link_share_claimant_count']({ count: 103 }));
    expect(screen.getByText(m['edit.page_access.link_share_more']({ count: 102 }))).toBeTruthy();
    expect(screen.getByText(m['edit.page_access.link_share_revoke_help']())).toBeTruthy();

    fireEvent.click(button(m['edit.page_access.link_share_revoke_user']({ username: 'ken' })));
    await screen.findByText(m['edit.page_access.link_share_revoke_failed']());
    expect(api.revoke).toHaveBeenCalledWith({ param: { pageId: 'page1', userId: id('2') } });

    fireEvent.click(button(m['edit.page_access.link_share_regenerate']()));
    await screen.findByDisplayValue(urlOf('new-key'));
  });
});

describe('link claims: a change that takes link access away asks first, in the same dialog as the other confirmations', () => {
  const LINK_DIGEST = '1'.repeat(64);
  const linkRefusal = (details: Record<string, unknown> = {}) => ({
    error: {
      code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED',
      message: 'x',
      details: { reason: 'link-claims-retired', digest: LINK_DIGEST, linkClaimantCount: 3, linkShareRevoked: false, ...details },
    },
  });
  const selfRefusal = { error: { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', message: 'x', details: { digest: DIGEST, reason: 'caller-loses-manage' } } };
  const linkConfirmed = { confirmDestructive: true, confirmationDigest: LINK_DIGEST, confirmationReason: 'link-claims-retired' };
  const selfConfirmed = { confirmDestructive: true, confirmationDigest: DIGEST, confirmationReason: 'caller-loses-manage' };

  beforeEach(() => {
    api.summary.mockImplementation(() => respond(200, summary({ policyState: 'explicit', inheritedFrom: null })));
    api.policy.mockImplementation(() => respond(200, explicitPolicy()));
  });

  const startEdit = async (props: Parameters<typeof renderPanel>[0] = {}) => {
    const rendered = renderPanel(props);
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.edit_own']() }));
    return rendered;
  };
  const save = (refusal: unknown) => {
    api.put.mockImplementationOnce(() => respond(409, refusal));
    fireEvent.click(button(m['edit.page_access.save']()));
    return screen.findByRole('alertdialog');
  };
  const apply = (dialog: HTMLElement, name: string, next: () => Promise<unknown>) => {
    api.put.mockImplementationOnce(next);
    fireEvent.click(within(dialog).getByRole('button', { name }));
  };

  it('words the warning by how many people lose access and whether shared links stop working, and sends nothing on cancel', async () => {
    await startEdit();
    const people = (dialog: HTMLElement) => dialog.textContent ?? '';
    let dialog = await save(linkRefusal({ linkClaimantCount: 1 }));
    expect(within(dialog).getByText(m['edit.page_access.confirm_link_claims_title']())).toBeTruthy();
    expect(people(dialog)).toContain(m['edit.page_access.confirm_link_claims_one']());
    expect(people(dialog)).not.toContain(m['edit.page_access.confirm_link_share_revoked']());
    expect(within(dialog).queryByText(m['edit.page_access.confirm_contact_admin']())).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: m['common.cancel']() }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(api.put).toHaveBeenCalledTimes(1);

    dialog = await save(linkRefusal({ linkClaimantCount: 12, linkShareRevoked: true }));
    expect(people(dialog)).toContain(m['edit.page_access.confirm_link_claims_count']({ count: 12 }));
    expect(people(dialog)).toContain(m['edit.page_access.confirm_link_share_revoked']());
    fireEvent.click(within(dialog).getByRole('button', { name: m['common.cancel']() }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    dialog = await save(linkRefusal({ linkClaimantCount: 0, linkShareRevoked: true }));
    expect(people(dialog)).toContain(m['edit.page_access.confirm_link_share_revoked']());
    expect(people(dialog)).not.toMatch(/人のアクセス|people who joined|person who joined/);
    fireEvent.click(within(dialog).getByRole('button', { name: m['common.cancel']() }));
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());

    dialog = await save(linkRefusal({ linkClaimantCount: null, linkShareRevoked: null }));
    expect(people(dialog)).toContain(m['edit.page_access.confirm_link_claims_unknown']());
    expect(people(dialog)).toContain(m['edit.page_access.confirm_link_share_maybe_revoked']());
  });

  it('says that those people can still open the page when the new settings let everyone', async () => {
    api.policy.mockImplementation(() =>
      respond(
        200,
        explicitPolicy({
          bindings: [
            { principalType: 'role', principalId: EVERYONE, level: 'read' },
            { principalType: 'user', principalId: id('1'), level: 'manage' },
          ],
        }),
      ),
    );
    await startEdit();
    const dialog = await save(linkRefusal({ linkClaimantCount: 12 }));
    expect(dialog.textContent).toContain(m['access_plan.link_record_removed']({ count: 12 }));
    expect(dialog.textContent).not.toContain(m['edit.page_access.confirm_link_claims_count']({ count: 12 }));
  });

  it('sends the link confirmation under a new key with the same revision, and the existing reason asked next carries it along', async () => {
    await startEdit();
    const dialog = await save(linkRefusal());
    apply(dialog, m['edit.page_access.confirm_link_claims_apply'](), () => respond(409, selfRefusal));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(keyOf(api.put, 1)).not.toBe(keyOf(api.put, 0));
    expect(callArg(api.put, 1).json).toEqual({ ...callArg(api.put, 0).json, ...linkConfirmed });
    expect(callArg(api.put, 1).json.expectedRevision).toBe(OWN_HEAD);

    const next = await screen.findByText(m['edit.page_access.confirm_self_title']());
    apply(next.closest('[role="alertdialog"]') as HTMLElement, m['edit.page_access.confirm_self_apply'](), () => respond(200, SUCCESS));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(3));
    expect(callArg(api.put, 2).json).toEqual({ ...callArg(api.put, 0).json, ...selfConfirmed, linkClaimConfirmationDigest: LINK_DIGEST });
    expect(keyOf(api.put, 2)).not.toBe(keyOf(api.put, 1));
  });

  it('keeps the existing confirmation given first when the link warning comes back', async () => {
    await startEdit();
    const dialog = await save(selfRefusal);
    apply(dialog, m['edit.page_access.confirm_self_apply'](), () => respond(409, linkRefusal()));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    expect(callArg(api.put, 1).json).toEqual({ ...callArg(api.put, 0).json, ...selfConfirmed });

    const next = await screen.findByText(m['edit.page_access.confirm_link_claims_title']());
    apply(next.closest('[role="alertdialog"]') as HTMLElement, m['edit.page_access.confirm_link_claims_apply'](), () => respond(200, SUCCESS));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(3));
    expect(callArg(api.put, 2).json).toEqual({ ...callArg(api.put, 0).json, ...selfConfirmed, linkClaimConfirmationDigest: LINK_DIGEST });
  });

  it('reads again and sends the link confirmation along when an answer carries the code alone, under a new key and the same revision', async () => {
    await startEdit();
    const dialog = await save(linkRefusal());
    apply(dialog, m['edit.page_access.confirm_link_claims_apply'](), () =>
      respond(409, { error: { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', message: 'x' } }),
    );
    api.put.mockImplementationOnce(() => respond(409, selfRefusal));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(3));
    expect(callArg(api.put, 2).json).toEqual({ ...callArg(api.put, 0).json, ...linkConfirmed });
    expect(keyOf(api.put, 2)).not.toBe(keyOf(api.put, 1));
    expect(callArg(api.put, 2).json.expectedRevision).toBe(OWN_HEAD);
    const asked = await screen.findByText(m['edit.page_access.confirm_self_title']());
    apply(asked.closest('[role="alertdialog"]') as HTMLElement, m['edit.page_access.confirm_self_apply'](), () => respond(200, SUCCESS));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(4));
    // Back to the three fields of the one answer that has none to give: the link digest, which was given first.
    expect(callArg(api.put, 3).json).toEqual({ ...callArg(api.put, 0).json, ...selfConfirmed, linkClaimConfirmationDigest: LINK_DIGEST });
  });

  it('puts the carried link digest back into the three confirmation fields when the answer to both carries the code alone', async () => {
    await startEdit();
    const dialog = await save(selfRefusal);
    apply(dialog, m['edit.page_access.confirm_self_apply'](), () => respond(409, linkRefusal()));
    const next = await screen.findByText(m['edit.page_access.confirm_link_claims_title']());
    apply(next.closest('[role="alertdialog"]') as HTMLElement, m['edit.page_access.confirm_link_claims_apply'](), () =>
      respond(409, { error: { code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED', message: 'x' } }),
    );
    api.put.mockImplementationOnce(() => respond(200, SUCCESS));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(4));
    expect(callArg(api.put, 3).json).toEqual({ ...callArg(api.put, 0).json, ...linkConfirmed });
    expect(keyOf(api.put, 3)).not.toBe(keyOf(api.put, 2));
  });

  it('shows a warning that lost a field as an ordinary failure and never sends it again by itself', async () => {
    await startEdit();
    api.put.mockImplementationOnce(() => respond(409, linkRefusal({ linkClaimantCount: undefined })));
    fireEvent.click(button(m['edit.page_access.save']()));
    await screen.findByText(m['edit.page_access.failed']({ code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED' }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(api.put).toHaveBeenCalledTimes(1);
  });

  it('asks nothing when the answer arrives after the panel was closed or the edit was changed', async () => {
    const { reopen } = await startEdit();
    let release: (value: unknown) => void = () => undefined;
    api.put.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
    reopen(false);
    reopen(true);
    await ready();
    await act(async () => release(await respond(409, linkRefusal())));
    expect(screen.queryByRole('alertdialog')).toBeNull();

    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.edit_own']() }));
    api.put.mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole('button', { name: m['edit.page_access.add_user']() }));
    await act(async () => release(await respond(409, linkRefusal())));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  describe('a status check that answers with the link warning', () => {
    const heldPut = (client: ReturnType<typeof renderPanel>['client']) => {
      const body = { expectedRevision: OWN_HEAD, bindings: [{ principalType: 'user', principalId: id('1'), level: 'manage' }] };
      act(() => {
        const store = getPageAccessOperationStore(client);
        store.register({ method: 'put', body, actorId: 'u1', pageId: 'page1', pagePath: '/docs', authorityMode: 'model', key: 'held-put' });
        store.settle('held-put', { kind: 'pending', operationId: id('9') });
      });
    };
    const heldDelete = (client: ReturnType<typeof renderPanel>['client']) => {
      const body = { expectedRevision: OWN_HEAD, expectedInheritedSource: { policyId: ROOT_POLICY, headRevision: ROOT_HEAD } };
      act(() => {
        const store = getPageAccessOperationStore(client);
        store.register({ method: 'delete', body, actorId: 'u1', pageId: 'page1', pagePath: '/docs', authorityMode: 'model', key: 'held-delete' });
        store.settle('held-delete', { kind: 'pending', operationId: id('9') });
      });
    };
    const recheck = () => fireEvent.click(screen.getByRole('button', { name: m['edit.page_access.held_recheck']() }));

    it('says the change was not applied and to save again while the draft is there, then asks on the next save', async () => {
      const { client } = await startEdit();
      heldPut(client);
      api.put.mockImplementationOnce(() => respond(409, linkRefusal()));
      recheck();
      await screen.findByText(m['edit.page_access.link_claims_resubmit']());
      expect(screen.queryByRole('alertdialog')).toBeNull();
      await waitFor(() => expect(getPageAccessOperationStore(client).getSnapshot()).toHaveLength(0));

      const dialog = await save(linkRefusal());
      expect(within(dialog).getByText(m['edit.page_access.confirm_link_claims_title']())).toBeTruthy();
      expect(keyOf(api.put, 1)).not.toBe('held-put');
    });

    it('says to make the change again when the panel was closed and opened again, for a replacement and for a removal', async () => {
      const { client, reopen } = await startEdit();
      heldPut(client);
      reopen(false);
      reopen(true);
      await ready();
      api.put.mockImplementationOnce(() => respond(409, linkRefusal()));
      recheck();
      await screen.findByText(m['edit.page_access.link_claims_redo']());
      expect(screen.queryByRole('alertdialog')).toBeNull();

      heldDelete(client);
      api.del.mockImplementationOnce(() => respond(409, linkRefusal()));
      recheck();
      await waitFor(() => expect(api.del).toHaveBeenCalledTimes(1));
      await screen.findByText(m['edit.page_access.link_claims_redo']());
    });

    it('says to press the inherit button again while the removal preview is there', async () => {
      const { client } = renderPanel();
      await ready();
      fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.revert']() }));
      heldDelete(client);
      api.del.mockImplementationOnce(() => respond(409, linkRefusal()));
      recheck();
      await screen.findByText(m['edit.page_access.link_claims_remove_again']());
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(screen.getByTestId('page-access-removal-preview')).toBeTruthy();
    });
  });
});

describe('a user page range', () => {
  const owned = () =>
    inheritedPolicy({
      bindings: [
        { principalType: 'role', principalId: EVERYONE, level: 'read' },
        { principalType: 'user', principalId: id('2'), level: 'manage' },
      ],
      userNames: { [id('2')]: { name: 'Ken', username: 'ken' } },
    });

  beforeEach(() => {
    useAuth.mockReturnValue({ user: { id: id('2'), admin: false } });
    api.summary.mockImplementation(() => respond(200, summary()));
    api.policy.mockImplementation(() => respond(200, owned()));
    api.myRoles.mockImplementation(() => respond(200, []));
  });

  it('says whose manage the default keeps, and offers no way to lower or remove that row below the home', async () => {
    renderPanel({ pagePath: '/user/ken/notes' });
    await ready();
    await screen.findByText(m['edit.page_access.state_follows_default_owner']({ name: 'ken' }));
    act(() => button(m['edit.page_access.create_own']()).click());
    const row = screen.getByTestId('page-access-owner-row');
    expect(within(row).queryByRole('button')).toBeNull();
    expect(within(row).queryByRole('combobox')).toBeNull();
    expect(row).toHaveTextContent(m['edit.page_access.owner_locked']());
  });

  it.each(['read', 'edit'] as const)('leaves a %s row of the range user changeable and removable', async (level) => {
    api.policy.mockImplementation(() => respond(200, { ...owned(), bindings: [owned().bindings[0], { principalType: 'user', principalId: id('2'), level }] }));
    renderPanel({ pagePath: '/user/ken/notes' });
    await ready();
    act(() => button(m['edit.page_access.create_own']()).click());
    expect(screen.queryByTestId('page-access-owner-row')).toBeNull();
    expect(screen.queryByText(m['edit.page_access.owner_locked']())).toBeNull();
  });

  it("locks nothing outside that user's range", async () => {
    renderPanel({ pagePath: '/user/kenx/notes' });
    await ready();
    await screen.findByRole('button', { name: m['edit.page_access.create_own']() });
    expect(screen.queryByText(m['edit.page_access.owner_locked']())).toBeNull();
    act(() => button(m['edit.page_access.create_own']()).click());
    expect(screen.queryByTestId('page-access-owner-row')).toBeNull();
    expect(screen.getAllByTestId('page-access-row')).toHaveLength(1);
  });
});

describe('a change the server is still carrying out (202 running)', () => {
  const OPERATION = id('8');
  const RUNNING = { operationId: OPERATION, outcome: 'running', code: 'AUTHORIZATION_OPERATION_RUNNING' };
  const progress = (over: Record<string, unknown> = {}) => ({
    operationId: OPERATION,
    state: 'running',
    stage: 'releasing',
    done: 100,
    total: 250,
    code: null,
    ...over,
  });
  const save = async () => {
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.create_own']() }));
    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(1));
  };
  const reread = (client: QueryClient) =>
    act(async () => {
      await client.refetchQueries({ queryKey: ['page-access', 'operation'] });
    });
  const row = () => screen.getByTestId('page-access-held-operation');

  beforeEach(() => {
    api.put.mockImplementation(() => respond(202, RUNNING));
    api.progress.mockImplementation(() => respond(200, progress()));
  });

  it('shows the pages done out of all, then the save as successful once it ends', async () => {
    const { client } = renderPanel();
    await ready();
    await save();
    await waitFor(() => expect(row()).toHaveTextContent(m['edit.page_access.held_progress']({ done: 100, total: 250 })));
    expect(row()).toHaveTextContent(m['edit.page_access.held_running']());
    expect(screen.queryByText(m['edit.page_access.held_pending']())).toBeNull();
    expect(callArg(api.put, 0).header.prefer).toBe('respond-async');
    expect(window.localStorage.getItem('crowi.pageAccess.runningOperations')).toContain(OPERATION);

    api.progress.mockImplementation(() => respond(200, progress({ state: 'applied', stage: null, done: 250 })));
    await reread(client);
    await waitFor(() => expect(screen.queryByTestId('page-access-held-operation')).toBeNull());
    expect(screen.getByText(m['edit.page_access.saved']())).toBeTruthy();
    expect(window.localStorage.getItem('crowi.pageAccess.runningOperations')).toBeNull();
    expect(api.put).toHaveBeenCalledTimes(1);
  });

  it('follows an interrupted change until it is applied, without anything being pressed', async () => {
    api.progress.mockImplementation(() => respond(200, progress({ state: 'waiting' })));
    const { client } = renderPanel();
    await ready();
    await save();
    await waitFor(() => expect(row()).toHaveTextContent(m['edit.page_access.held_waiting']()));
    api.progress.mockImplementation(() => respond(200, progress({ state: 'applied', stage: null })));
    await reread(client);
    await waitFor(() => expect(screen.getByText(m['edit.page_access.saved']())).toBeTruthy());
  });

  it('says the save succeeded after a reload, from the record alone, once the change is applied', async () => {
    api.progress.mockImplementation(() => respond(200, progress({ state: 'waiting' })));
    renderPanel();
    await ready();
    await save();
    await waitFor(() => expect(row()).toHaveTextContent(m['edit.page_access.held_waiting']()));
    cleanup();

    const { client } = renderPanel();
    await waitFor(() => expect(row()).toHaveTextContent(m['edit.page_access.held_change']()));
    api.progress.mockImplementation(() => respond(200, progress({ state: 'applied', stage: null, done: 250 })));
    await reread(client);
    await waitFor(() => expect(screen.getByText(m['edit.page_access.saved']())).toBeTruthy());
    expect(screen.queryByTestId('page-access-held-operation')).toBeNull();
    expect(window.localStorage.getItem('crowi.pageAccess.runningOperations')).toBeNull();
    expect(api.put).toHaveBeenCalledTimes(1);
  });

  it('lists no move of this Page among its policy changes', async () => {
    window.localStorage.setItem(
      'crowi.pageAccess.runningOperations',
      JSON.stringify([{ kind: 'move', actorId: 'u1', pageId: 'page1', pagePath: '/docs', toPath: '/archive', operationId: OPERATION }]),
    );
    renderPanel();
    await ready();
    expect(screen.queryByTestId('page-access-held-operation')).toBeNull();
    expect(api.progress).not.toHaveBeenCalled();
  });

  it.each([
    ['applied', { state: 'applied', stage: null, done: 250 }, () => m['edit.page_access.earlier_applied']()],
    ['failed', { state: 'failed', stage: null, code: 'CONFLICT' }, () => m['edit.page_access.earlier_failed']()],
  ])('keeps an edit that was never sent when the change from before a reload has %s', async (_name, end, text) => {
    api.progress.mockImplementation(() => respond(200, progress({ state: 'waiting' })));
    renderPanel();
    await ready();
    await save();
    await waitFor(() => expect(row()).toHaveTextContent(m['edit.page_access.held_waiting']()));
    cleanup();

    const { client } = renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.create_own']() }));
    fireEvent.click(screen.getByRole('checkbox'));
    api.progress.mockImplementation(() => respond(200, progress(end)));
    await reread(client);
    await waitFor(() => expect(screen.getByText(text())).toBeTruthy());
    expect(screen.getByRole('checkbox')).toBeChecked();
    expect(screen.queryByText(m['edit.page_access.saved']())).toBeNull();
    expect(screen.queryByTestId('page-access-held-operation')).toBeNull();
    expect(button(m['edit.page_access.reload']())).toBeTruthy();
    expect(api.put).toHaveBeenCalledTimes(1);
  });

  it('keeps an edit whose save was refused when the change from before a reload ends', async () => {
    api.progress.mockImplementation(() => respond(200, progress({ state: 'waiting' })));
    renderPanel();
    await ready();
    await save();
    await waitFor(() => expect(row()).toHaveTextContent(m['edit.page_access.held_waiting']()));
    cleanup();

    api.put.mockImplementation(() => respond(409, { error: { code: 'AUTHORIZATION_OPERATION_IN_PROGRESS', message: 'x' } }));
    const { client } = renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.create_own']() }));
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(button(m['edit.page_access.save']()));
    await waitFor(() => expect(screen.getByText(m['edit.page_access.held_pending']())).toBeTruthy());
    api.progress.mockImplementation(() => respond(200, progress({ state: 'applied', stage: null, done: 250 })));
    await reread(client);
    await waitFor(() => expect(screen.getByText(m['edit.page_access.earlier_applied']())).toBeTruthy());
    expect(screen.getByRole('checkbox')).toBeChecked();
    expect(screen.queryByText(m['edit.page_access.saved']())).toBeNull();
  });

  it('keeps an edit changed after its save when the status check says the save succeeded', async () => {
    api.put.mockImplementation(() => respond(202, { operationId: OPERATION, outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' }));
    renderPanel();
    await ready();
    await save();
    await waitFor(() => expect(row()).toHaveTextContent(m['edit.page_access.held_pending']()));
    fireEvent.click(screen.getByRole('checkbox'));
    api.put.mockImplementation(() => respond(200, SUCCESS));
    fireEvent.click(within(row()).getByRole('button', { name: m['edit.page_access.held_recheck']() }));
    await waitFor(() => expect(screen.getByText(m['edit.page_access.earlier_applied']())).toBeTruthy());
    expect(screen.getByRole('checkbox')).toBeChecked();
    expect(screen.queryByText(m['edit.page_access.saved']())).toBeNull();
  });

  it('keeps an open return to the inherited settings when the change from before a reload ends', async () => {
    api.progress.mockImplementation(() => respond(200, progress({ state: 'waiting' })));
    renderPanel();
    await ready();
    await save();
    await waitFor(() => expect(row()).toHaveTextContent(m['edit.page_access.held_waiting']()));
    cleanup();

    api.policy.mockImplementation(() => respond(200, explicitPolicy()));
    const { client } = renderPanel();
    await ready();
    fireEvent.click(await screen.findByRole('button', { name: m['edit.page_access.revert']() }));
    api.progress.mockImplementation(() => respond(200, progress({ state: 'applied', stage: null, done: 250 })));
    await reread(client);
    await waitFor(() => expect(screen.getByText(m['edit.page_access.earlier_applied']())).toBeTruthy());
    expect(screen.getByTestId('page-access-removal-preview')).toBeTruthy();
    expect(screen.queryByText(m['edit.page_access.saved']())).toBeNull();
  });

  it('reads the settings again when another tab removes the record of a change to this Page', async () => {
    api.progress.mockImplementation(() => respond(200, progress({ state: 'waiting' })));
    renderPanel();
    await ready();
    await save();
    await waitFor(() => expect(row()).toHaveTextContent(m['edit.page_access.held_waiting']()));
    cleanup();

    api.summary.mockImplementation(() => respond(404, { error: { code: 'PAGE_NOT_FOUND', message: 'x' } }));
    renderPanel();
    await waitFor(() => expect(screen.getByText(m['edit.page_access.not_found']())).toBeTruthy());
    api.summary.mockImplementation(() => respond(200, summary()));
    const raw = window.localStorage.getItem('crowi.pageAccess.runningOperations');
    act(() => {
      window.localStorage.removeItem('crowi.pageAccess.runningOperations');
      window.dispatchEvent(new StorageEvent('storage', { key: 'crowi.pageAccess.runningOperations', oldValue: raw, newValue: null }));
    });
    await ready();
    expect(screen.queryByTestId('page-access-held-operation')).toBeNull();
  });

  it.each([
    ['CONFLICT', () => m['edit.page_access.conflict']()],
    ['POLICY_UNUSABLE', () => m['edit.page_access.unusable']()],
    ['POLICY_REVISION_STALE', () => m['edit.page_access.stale']()],
    ['VALIDATION_ERROR', () => m['edit.page_access.failed']({ code: 'VALIDATION_ERROR' })],
  ])('says a change that failed with %s as the synchronous failure does', async (code, text) => {
    api.progress.mockImplementation(() => respond(200, progress({ state: 'failed', stage: null, code })));
    renderPanel();
    await ready();
    await save();
    await waitFor(() => expect(screen.getByText(text())).toBeTruthy());
    expect(screen.queryByTestId('page-access-held-operation')).toBeNull();
  });

  it('sends nothing by itself when a confirmation was needed, keeps the edit, and asks on the next save', async () => {
    api.progress.mockImplementation(() => respond(200, progress({ state: 'failed', stage: null, code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED' })));
    renderPanel();
    await ready();
    await save();
    await waitFor(() => expect(screen.getByText(m['edit.page_access.confirm_again']())).toBeTruthy());
    expect(api.put).toHaveBeenCalledTimes(1);
    api.put.mockImplementation(() => respond(409, confirmRefusal));
    await waitFor(() => expect(button(m['edit.page_access.save']())).toBeEnabled());
    fireEvent.click(button(m['edit.page_access.save']()));
    expect(await screen.findByRole('alertdialog')).toBeTruthy();
  });

  it('keeps a request a 202 for an owed invalidation answered, reads no progress for it, and resends it', async () => {
    api.put.mockImplementation(() => respond(202, { operationId: OPERATION, outcome: 'pending', code: 'AUTHORIZATION_INVALIDATION_PENDING' }));
    renderPanel();
    await ready();
    await save();
    await waitFor(() => expect(row()).toHaveTextContent(m['edit.page_access.held_pending']()));
    expect(api.progress).not.toHaveBeenCalled();
    fireEvent.click(within(row()).getByRole('button', { name: m['edit.page_access.held_recheck']() }));
    await waitFor(() => expect(api.put).toHaveBeenCalledTimes(2));
  });

  it('keeps the held request and its status check when the progress is not found', async () => {
    api.progress.mockImplementation(() => respond(404, { error: { code: 'NOT_FOUND' } }));
    renderPanel();
    await ready();
    await save();
    await waitFor(() => expect(window.localStorage.getItem('crowi.pageAccess.runningOperations')).toBeNull());
    expect(within(row()).getByRole('button', { name: m['edit.page_access.held_recheck']() })).toBeEnabled();
  });

  it('shows the count again after the panel was closed, and from the record alone after a reload', async () => {
    const view = renderPanel();
    await ready();
    await save();
    await waitFor(() => expect(row()).toHaveTextContent('100'));
    view.reopen(false);
    view.reopen(true);
    await waitFor(() => expect(row()).toHaveTextContent('100'));
    cleanup();

    renderPanel();
    await waitFor(() => expect(row()).toHaveTextContent(m['edit.page_access.held_progress']({ done: 100, total: 250 })));
    expect(row()).toHaveTextContent(m['edit.page_access.held_change']());
    cleanup();

    useAuth.mockReturnValue({ user: { id: 'u2', admin: false }, isAuthenticated: true });
    renderPanel();
    await ready();
    expect(screen.queryByTestId('page-access-held-operation')).toBeNull();
  });
});
