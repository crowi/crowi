import type { UserProfileResponse } from '@crowi/api-contract';
import * as m from '@paraglide/messages.js';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mutateAsync, hasPasskeys } = vi.hoisted(() => ({ mutateAsync: vi.fn(), hasPasskeys: { current: true } }));
vi.mock('@/lib/use-profile', () => ({ useUpdatePassword: () => ({ mutateAsync, isPending: false }) }));
vi.mock('@/lib/use-passkeys', () => ({ useHasPasskeys: () => hasPasskeys.current }));

import { PasswordForm } from './password-form';

const profile = (hasPassword: boolean) => ({ id: 'u1', hasPassword }) as UserProfileResponse;
const NEW = 'Abcdef1!';

const save = async (hasPassword = true) => {
  render(<PasswordForm profile={profile(hasPassword)} />);
  if (hasPassword) fireEvent.change(screen.getByLabelText(m['me.password.field_old']()), { target: { value: 'old' } });
  fireEvent.change(screen.getByLabelText(m['me.password.field_new']()), { target: { value: NEW } });
  fireEvent.change(screen.getByLabelText(m['me.password.field_new_confirm']()), { target: { value: NEW } });
  await act(async () => {
    fireEvent.submit(screen.getByLabelText(m['me.password.field_new']()).closest('form')!);
  });
};

beforeEach(() => {
  mutateAsync.mockReset().mockResolvedValue({});
  hasPasskeys.current = true;
});

describe('PasswordForm passkey notice (AC-18)', () => {
  it('says the keys keep working and links to them after a change', async () => {
    await save();

    expect(screen.getByText(m['passkey.s46']())).toBeInTheDocument();
    expect(screen.getByRole('link', { name: m['passkey.s45']() })).toHaveAttribute('href', '#passkeys');
  });

  it.each([
    ['there is no key or passkeys cannot be used', () => (hasPasskeys.current = false), true],
    ['it is the first password', () => {}, false],
  ])('says nothing when %s', async (_label, arrange, hasPassword) => {
    arrange();
    await save(hasPassword);

    expect(screen.getByText(m['me.password.success_save']())).toBeInTheDocument();
    expect(screen.queryByText(m['passkey.s46']())).toBeNull();
    expect(screen.queryByRole('link', { name: m['passkey.s45']() })).toBeNull();
  });
});
