import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { useExternalRoles, onTextChange } = vi.hoisted(() => ({ useExternalRoles: vi.fn(), onTextChange: vi.fn() }));
vi.mock('@/lib/use-admin-auth-providers', async () => {
  const actual = await vi.importActual<typeof import('@/lib/use-admin-auth-providers')>('@/lib/use-admin-auth-providers');
  return { ...actual, useExternalRoles };
});
vi.mock('@/lib/api-client', () => ({ apiClient: {}, acquireRefreshedToken: vi.fn(), apiBaseUrl: vi.fn(() => '/api') }));

import { ExternalRoleIdsField } from './external-role-ids-field';

const roles = [
  { id: '300', name: 'Admins' },
  { id: '200', name: 'Members' },
];

function Harness({ initial, disabled = false }: { initial: string; disabled?: boolean }) {
  const [text, setText] = useState(initial);
  const change = (next: string) => {
    onTextChange(next);
    setText(next);
  };
  return (
    <ExternalRoleIdsField
      provider="synth"
      text={text}
      onTextChange={change}
      fallback={<textarea id="field-roles" value={text} onChange={(e) => change(e.target.value)} />}
      disabled={disabled}
      id="field-roles"
      label="Required roles"
    />
  );
}

beforeEach(() => {
  useExternalRoles.mockReturnValue({ data: { status: 'ok', roles }, isError: false });
});

afterEach(cleanup);

describe('ExternalRoleIdsField (AC-21)', () => {
  it('lists the roles by name and writes the picked IDs back one per line', () => {
    render(<Harness initial="200" />);

    expect(screen.getByRole('group', { name: 'Required roles' })).toBeInTheDocument();
    expect(screen.getAllByRole('checkbox')).toHaveLength(2);
    expect(screen.getByRole('checkbox', { name: 'Members' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Admins' })).not.toBeChecked();
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('checkbox', { name: 'Admins' }));
    expect(onTextChange).toHaveBeenLastCalledWith('200\n300');

    fireEvent.click(screen.getByRole('checkbox', { name: 'Members' }));
    expect(onTextChange).toHaveBeenLastCalledWith('300');
  });

  it('marks a saved ID the server no longer has and lets it be removed', () => {
    render(<Harness initial={'200\n999'} />);

    const stale = screen.getByRole('checkbox', { name: /999.*サーバーに無い/ });
    expect(stale).toBeChecked();

    fireEvent.click(stale);

    expect(onTextChange).toHaveBeenLastCalledWith('200');
    expect(screen.queryByText('999')).not.toBeInTheDocument();
  });

  it('disables every checkbox while the form is saving', () => {
    render(<Harness initial="200" disabled />);

    for (const checkbox of screen.getAllByRole('checkbox')) expect(checkbox).toBeDisabled();
  });

  it.each([
    ['unavailable', { data: { status: 'unavailable', reason: 'not-configured' }, isError: false }, /bot token の設定が必要です/],
    ['failed', { data: { status: 'failed', reason: 'auth-failed' }, isError: false }, /ロールの一覧を読めませんでした: bot の認証に失敗した/],
    ['a failed request', { data: undefined, isError: true }, /ロールの一覧を読めませんでした: 不明なエラー/],
  ])('shows the textarea and the reason when the roles are %s, keeping a typed line break', (_name, query, note) => {
    useExternalRoles.mockReturnValue(query);

    render(<Harness initial="" />);

    expect(screen.getByText(note)).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
    const textarea = screen.getByLabelText('Required roles');
    fireEvent.change(textarea, { target: { value: 'A\n' } });
    expect(textarea).toHaveValue('A\n');
  });

  it('shows the textarea with no note while the roles are loading', () => {
    useExternalRoles.mockReturnValue({ data: undefined, isError: false });

    render(<Harness initial="200" />);

    expect(screen.getByLabelText('Required roles')).toHaveValue('200');
    expect(screen.queryByText(/ロール ID を 1 行に 1 つ/)).not.toBeInTheDocument();
  });
});
