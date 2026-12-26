import type { Role, RoleExternalKey } from '@crowi/api-contract';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** The mapping section with its real hooks; only the typed API client is faked. */
const api = vi.hoisted(() => ({
  keysGet: vi.fn(),
  keyPut: vi.fn(),
  keyPatch: vi.fn(),
  keyDelete: vi.fn(),
  providersGet: vi.fn(),
  externalRolesGet: vi.fn(),
}));

vi.mock('@/lib/api-client', () => ({
  apiClient: {
    admin: {
      roles: { ':id': { 'external-keys': { $get: api.keysGet }, 'external-key': { $put: api.keyPut, $patch: api.keyPatch, $delete: api.keyDelete } } },
      auth: { providers: { $get: api.providersGet, ':name': { 'external-roles': { $get: api.externalRolesGet } } } },
    },
  },
}));

import * as m from '@paraglide/messages.js';
import { AdminOperationPanel } from '@/components/admin/admin-operation-status';
import { useAdminOperationRunner } from '@/lib/use-admin-access';
import { RoleExternalKeysSection, useMappingFlow } from './role-external-keys-section';

const respond = (status: number, body: unknown) => Promise.resolve({ status, json: async () => body });
const ROLE_ID = 'a'.repeat(24);

const makeRole = (overrides: Partial<Role> = {}): Role => ({
  id: ROLE_ID,
  displayName: 'Editors',
  normalizedName: 'editors',
  description: '',
  color: null,
  order: 0,
  membership: 'explicit',
  protected: false,
  status: 'active',
  memberCount: 3,
  ownership: { kind: 'unowned' },
  ...overrides,
});

const mapping = (index: number, provider: string, externalId: string, label: string | null = null): RoleExternalKey => ({
  id: String(index).repeat(24),
  provider,
  externalId,
  roleId: ROLE_ID,
  label,
  createdAt: '2026-10-01T00:00:00.000Z',
});

const provider = (name: string, syncsExternalRoles = true) => ({
  name,
  plugin: `@crowi/plugin-${name}`,
  kind: 'oauth2',
  buttonLabel: name,
  configured: true,
  syncsExternalRoles,
  directory: 'configured',
});

const GUILD_ROLES = [
  { id: '111', name: 'Moderators' },
  { id: '222', name: 'Members' },
];
const APPLIED = { operationId: 'o'.repeat(24), outcome: 'applied', externalKey: { provider: 'discord', externalId: '222', roleId: ROLE_ID, present: true } };
const refusal = (code: string, details?: Record<string, unknown>) => ({ error: { code, message: 'x', ...(details ? { details } : {}) } });
const confirmationRequired = refusal('MAPPING_CONFIRMATION_REQUIRED', { memberCount: 3, managesPolicy: true });

function Harness({ role }: { role: Role }) {
  const runner = useAdminOperationRunner();
  const flow = useMappingFlow(runner, () => {});
  return (
    <>
      <AdminOperationPanel
        runner={runner}
        onRecheckOutcome={async (request, outcome) => {
          if (request.kind === 'external-key.set') await flow.followUp(request, outcome);
        }}
      />
      <RoleExternalKeysSection role={role} runner={runner} flow={flow} />
    </>
  );
}

function renderSection(role: Role = makeRole()) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <Harness role={role} />
    </QueryClientProvider>,
  );
}

/** Opens a Radix Select by its trigger and picks the option with this visible text. */
const pick = (trigger: HTMLElement, option: string) => {
  act(() => trigger.click());
  act(() => screen.getByRole('option', { name: option }).click());
};
const findRoleSelect = () => screen.findByRole('combobox', { name: m['admin.roles.external_keys.role_field']() });
const findIdInput = () => screen.findByLabelText(m['admin.roles.external_keys.id_field']());
const submitAdd = () => fireEvent.click(screen.getByRole('button', { name: m['admin.roles.external_keys.add']() }));
const addMembersRole = async () => {
  pick(await findRoleSelect(), 'Members');
  submitAdd();
};
const rowOf = async (externalId: string) => (await screen.findByText(externalId)).closest('li') as HTMLElement;

type Call = { header: Record<string, string>; json: Record<string, unknown> };
const callArg = (fn: ReturnType<typeof vi.fn>, index: number) => fn.mock.calls[index][0] as Call;
const keyOf = (index: number) => callArg(api.keyPut, index).header['idempotency-key'];

beforeEach(() => {
  Element.prototype.scrollIntoView ??= vi.fn();
  Element.prototype.hasPointerCapture ??= vi.fn(() => false);
  Element.prototype.releasePointerCapture ??= vi.fn();
  for (const fn of Object.values(api)) fn.mockReset();
  api.keysGet.mockImplementation(() => respond(200, { items: [mapping(1, 'discord', '111', 'mods')], next: null }));
  api.providersGet.mockImplementation(() => respond(200, { items: [provider('discord'), provider('plain', false)] }));
  api.externalRolesGet.mockImplementation(() => respond(200, { status: 'ok', roles: GUILD_ROLES }));
});

afterEach(cleanup);

describe('the mapping list', () => {
  it('shows each mapping with its role name, marking an id the server does not have and a provider that does not sync', async () => {
    api.keysGet.mockImplementation(() =>
      respond(200, { items: [mapping(1, 'discord', '111', 'mods'), mapping(2, 'discord', '999'), mapping(3, 'plain', '555')], next: null }),
    );
    renderSection();

    const named = await rowOf('111');
    await waitFor(() => expect(named).toHaveTextContent('Moderators'));
    expect(named).toHaveTextContent('discord');
    expect(named).toHaveTextContent(m['admin.roles.external_keys.label_value']({ label: 'mods' }));
    expect(named).not.toHaveTextContent(m['admin.roles.external_keys.missing']());

    const missing = await rowOf('999');
    expect(missing).toHaveTextContent(m['admin.roles.external_keys.missing']());
    expect(missing).toHaveTextContent(m['admin.roles.external_keys.label_value']({ label: '—' }));

    const inactive = await rowOf('555');
    expect(inactive).toHaveTextContent(m['admin.roles.external_keys.inactive']());
    expect(inactive).toHaveTextContent(m['admin.roles.external_keys.inactive_help']());
    expect(inactive).not.toHaveTextContent(m['admin.roles.external_keys.missing']());
    expect(api.externalRolesGet).not.toHaveBeenCalledWith({ param: { name: 'plain' } });
  });

  it('is not shown for a Role that every user belongs to', () => {
    renderSection(makeRole({ membership: 'implicit-all' }));

    expect(screen.queryByRole('heading', { name: m['admin.roles.external_keys.heading']() })).not.toBeInTheDocument();
    expect(api.keysGet).not.toHaveBeenCalled();
  });
});

describe('adding a mapping', () => {
  it('picks the role by name, without the ones already mapped to this Role', async () => {
    api.keyPut.mockImplementation(() => respond(200, APPLIED));
    renderSection();
    await rowOf('111');
    const select = await findRoleSelect();

    act(() => select.click());
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual(['Members']);
    act(() => screen.getByRole('option', { name: 'Members' }).click());
    submitAdd();

    await waitFor(() => expect(api.keyPut).toHaveBeenCalledTimes(1));
    expect(callArg(api.keyPut, 0).json).toEqual({ provider: 'discord', externalId: '222' });
  });

  it.each([
    ['there is no bot', { status: 'unavailable', reason: 'not-configured' }],
    ['the roles cannot be read', { status: 'failed', reason: 'unreachable' }],
  ])('takes an id and a label when %s', async (_name, directory) => {
    api.externalRolesGet.mockImplementation(() => respond(200, directory));
    api.keyPut.mockImplementation(() => respond(200, APPLIED));
    renderSection();
    const input = await findIdInput();
    expect(screen.queryByRole('combobox', { name: m['admin.roles.external_keys.role_field']() })).not.toBeInTheDocument();

    fireEvent.change(input, { target: { value: 'has a space' } });
    submitAdd();
    expect(screen.getByText(m['admin.roles.external_keys.id_invalid']())).toBeInTheDocument();
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(api.keyPut).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: ' 333 ' } });
    fireEvent.change(screen.getByLabelText(m['admin.roles.external_keys.label_optional_field']()), { target: { value: 'Staff' } });
    submitAdd();
    await waitFor(() => expect(api.keyPut).toHaveBeenCalledTimes(1));
    expect(callArg(api.keyPut, 0).json).toEqual({ provider: 'discord', externalId: '333', label: 'Staff' });
    await waitFor(async () => expect(await findIdInput()).toHaveValue(''));
  });

  it('says a typed id is already mapped to this Role instead of sending it again', async () => {
    api.externalRolesGet.mockImplementation(() => respond(200, { status: 'unavailable', reason: 'not-configured' }));
    renderSection();
    await rowOf('111');
    const input = await findIdInput();

    fireEvent.change(input, { target: { value: ' 111 ' } });
    submitAdd();
    expect(screen.getByRole('alert')).toHaveTextContent(m['admin.roles.external_keys.already_mapped']());
    expect(input).toHaveAttribute('aria-invalid', 'true');
    expect(api.keyPut).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '1112' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('says why nothing can be added when no provider syncs roles', async () => {
    api.providersGet.mockImplementation(() => respond(200, { items: [provider('plain', false)] }));
    renderSection();

    expect(await screen.findByText(m['admin.roles.external_keys.no_provider']())).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: m['admin.roles.external_keys.add']() })).not.toBeInTheDocument();
  });
});

describe('the confirmation of a first mapping', () => {
  it('shows what the mapping does and resends it confirmed under a new key', async () => {
    api.keyPut.mockImplementationOnce(() => respond(409, confirmationRequired)).mockImplementationOnce(() => respond(200, APPLIED));
    renderSection();
    await addMembersRole();

    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(m['admin.roles.external_keys.confirm_member_count']({ count: 3 }));
    expect(dialog).toHaveTextContent(m['admin.roles.external_keys.confirm_manages']());
    expect(dialog).toHaveTextContent(m['admin.roles.external_keys.confirm_aligned']({ provider: 'discord' }));
    expect(dialog).toHaveTextContent(m['admin.roles.external_keys.confirm_unlinked_stay']({ provider: 'discord' }));
    expect(dialog).toHaveTextContent(m['admin.roles.external_keys.confirm_manage_delegated']({ provider: 'discord' }));
    expect(callArg(api.keyPut, 0).json).not.toHaveProperty('confirmation');
    fireEvent.click(within(dialog).getByRole('button', { name: m['admin.roles.external_keys.confirm_action']() }));

    await waitFor(() => expect(screen.getByTestId('admin-operation-status')).toHaveTextContent(m['admin.authorization.status_succeeded']()));
    expect(callArg(api.keyPut, 1).json).toEqual({ provider: 'discord', externalId: '222', confirmation: { memberCount: 3, managesPolicy: true } });
    expect(keyOf(1)).not.toBe(keyOf(0));
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
  });

  it('asks again with the new values when the Role changed after the confirmation', async () => {
    api.keyPut
      .mockImplementationOnce(() => respond(409, confirmationRequired))
      .mockImplementationOnce(() => respond(409, refusal('MAPPING_CONFIRMATION_STALE', { memberCount: 5, managesPolicy: false })));
    renderSection();
    await addMembersRole();
    fireEvent.click(within(await screen.findByRole('alertdialog')).getByRole('button', { name: m['admin.roles.external_keys.confirm_action']() }));

    await waitFor(() => expect(screen.getByRole('alertdialog')).toHaveTextContent(m['admin.roles.external_keys.confirm_member_count']({ count: 5 })));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent(m['errors.mapping_confirmation_stale']());
    expect(dialog).toHaveTextContent(m['admin.roles.external_keys.confirm_not_manages']());
    expect(dialog).not.toHaveTextContent(m['admin.roles.external_keys.confirm_manage_delegated']({ provider: 'discord' }));
  });

  it('asks once more, unconfirmed and under a new key, when the refusal carries no values', async () => {
    api.keyPut
      .mockImplementationOnce(() => respond(409, refusal('MAPPING_CONFIRMATION_REQUIRED')))
      .mockImplementationOnce(() => respond(409, confirmationRequired));
    renderSection();
    await addMembersRole();

    expect(await screen.findByRole('alertdialog')).toHaveTextContent(m['admin.roles.external_keys.confirm_member_count']({ count: 3 }));
    expect(api.keyPut).toHaveBeenCalledTimes(2);
    expect(callArg(api.keyPut, 1).json).toEqual(callArg(api.keyPut, 0).json);
    expect(keyOf(1)).not.toBe(keyOf(0));
  });

  it('names the provider that already manages the Role', async () => {
    api.keyPut.mockImplementation(() => respond(409, refusal('EXTERNAL_KEY_OWNER_CONFLICT', { provider: 'other' })));
    renderSection();
    await addMembersRole();

    expect(await screen.findByTestId('external-key-refusal')).toHaveTextContent(m['admin.roles.external_keys.owner_conflict']({ provider: 'other' }));
  });
});

describe('changing a mapping', () => {
  const target = 'discord Moderators';

  it.each([
    ['rewrites', 'Moderation team', 'Moderation team'],
    ['removes', '  ', null],
  ])('%s a label in place and reads the list again', async (_name, typed, sent) => {
    api.keyPatch.mockImplementation(() => respond(200, APPLIED));
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: m['admin.roles.external_keys.label_edit_named']({ target }) }));
    fireEvent.change(screen.getByLabelText(m['admin.roles.external_keys.label_field']()), { target: { value: typed } });
    const reads = api.keysGet.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.external_keys.label_save']() }));

    await waitFor(() => expect(api.keysGet.mock.calls.length).toBeGreaterThan(reads));
    expect(callArg(api.keyPatch, 0).json).toEqual({ provider: 'discord', externalId: '111', label: sent });
    await waitFor(() => expect(screen.queryByRole('button', { name: m['admin.roles.external_keys.label_save']() })).not.toBeInTheDocument());
  });

  it.each([
    ['a label', 'mods', ' mods '],
    ['no label', null, ''],
  ])('closes the field without sending when %s is saved unchanged', async (_name, label, typed) => {
    api.keysGet.mockImplementation(() => respond(200, { items: [mapping(1, 'discord', '111', label)], next: null }));
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: m['admin.roles.external_keys.label_edit_named']({ target }) }));
    fireEvent.change(screen.getByLabelText(m['admin.roles.external_keys.label_field']()), { target: { value: typed } });
    fireEvent.click(screen.getByRole('button', { name: m['admin.roles.external_keys.label_save']() }));

    await waitFor(() => expect(screen.queryByRole('button', { name: m['admin.roles.external_keys.label_save']() })).not.toBeInTheDocument());
    expect(api.keyPatch).not.toHaveBeenCalled();
  });

  it('removes a mapping only after the confirmation and reads the list again', async () => {
    api.keyDelete.mockImplementation(() => respond(200, APPLIED));
    renderSection();
    fireEvent.click(await screen.findByRole('button', { name: m['admin.roles.external_keys.remove_named']({ target }) }));
    const dialog = await screen.findByRole('alertdialog');
    expect(dialog).toHaveTextContent(m['admin.roles.external_keys.remove_body']({ provider: 'discord' }));
    expect(api.keyDelete).not.toHaveBeenCalled();
    const reads = api.keysGet.mock.calls.length;
    fireEvent.click(within(dialog).getByRole('button', { name: m['admin.roles.external_keys.remove_confirm']() }));

    await waitFor(() => expect(api.keysGet.mock.calls.length).toBeGreaterThan(reads));
    expect(callArg(api.keyDelete, 0).json).toEqual({ provider: 'discord', externalId: '111' });
  });
});
