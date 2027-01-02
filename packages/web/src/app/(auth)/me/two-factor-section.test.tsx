import * as m from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const api = vi.hoisted(() => ({
  status: vi.fn(),
  setup: vi.fn(),
  confirm: vi.fn(),
  acknowledge: vi.fn(),
  regenerate: vi.fn(),
  disable: vi.fn(),
  storeTokens: vi.fn(),
  clearTokens: vi.fn(),
  push: vi.fn(),
  capability: vi.fn(),
  passkeys: vi.fn(),
}));

vi.mock('@/lib/api-client', () => ({
  apiFetchForPasskeys: () => fetch,
  apiClient: {
    auth: { passkeys: { capability: { $get: api.capability } } },
    me: {
      passkeys: { $get: api.passkeys },
      'two-factor': {
        $get: api.status,
        $delete: api.disable,
        setup: { $post: api.setup, confirm: { $post: api.confirm } },
        'backup-codes': { acknowledge: { $post: api.acknowledge }, regenerate: { $post: api.regenerate } },
      },
    },
  },
}));
vi.mock('@/lib/auth-token', () => ({ storeTokens: api.storeTokens, clearTokens: api.clearTokens }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: api.push }) }));
vi.mock('qrcode.react', () => ({ QRCodeSVG: ({ value }: { value: string }) => <svg data-testid="qr" data-value={value} /> }));

import { registerPasskeysHeading } from '@/components/passkey/passkey-review-link';
import { makeApiResponse } from '@/lib/test-utils/mocks';
import { TwoFactorSection } from './two-factor-section';

const OFF = {
  enabled: false,
  enabledAt: null,
  backupCodesRemaining: 0,
  backupCodesConfirmed: false,
  hasPassword: true,
  encryptionAvailable: true,
  required: false,
  setupRequired: false,
};
const ON = { ...OFF, enabled: true, enabledAt: '2026-01-02T00:00:00.000Z', backupCodesRemaining: 10, backupCodesConfirmed: true };
const SECRET = 'JBSWY3DPEHPK3PXP';
const URI = `otpauth://totp/Crowi:a%40example.com?secret=${SECRET}`;
const CODES = Array.from({ length: 10 }, (_, i) => `CODE-${i}`);
const ISSUED = { backupCodes: CODES, backupCodesGeneratedAt: 'g1', accessToken: 'at', refreshToken: 'rt', expiresIn: 60 };

let current = OFF as typeof OFF | typeof ON;
const assign = vi.fn();

beforeEach(() => {
  for (const fn of Object.values(api)) fn.mockReset();
  assign.mockReset();
  current = OFF;
  api.capability.mockResolvedValue(makeApiResponse(200, { available: false, reason: 'INSECURE_ORIGIN' }));
  api.status.mockImplementation(async () => makeApiResponse(200, current));
  api.setup.mockResolvedValue(makeApiResponse(200, { otpauthUri: URI, manualEntrySecret: SECRET, expiresAt: new Date(Date.now() + 600_000).toISOString() }));
  api.confirm.mockImplementation(async () => {
    current = { ...ON, backupCodesConfirmed: false };
    return makeApiResponse(200, ISSUED);
  });
  api.acknowledge.mockImplementation(async () => {
    current = ON;
    return makeApiResponse(200, { backupCodesConfirmed: true });
  });
  vi.stubGlobal('location', { ...window.location, assign });
});
afterEach(cleanup);

async function renderSection(status: typeof current = OFF) {
  current = status;
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <TwoFactorSection ownerId="u1" />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(screen.queryByRole('status')).toBeNull());
}

const button = (name: string) => screen.getByRole('button', { name });
const queryButton = (name: string) => screen.queryByRole('button', { name });
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

async function submitPassword() {
  fireEvent.click(button(m['me.two_factor.enable']()));
  type(m['me.two_factor.password_label'](), 'secret-password');
  fireEvent.click(screen.getAllByRole('button', { name: m['me.two_factor.enable'](), hidden: true }).at(-1)!);
}

async function showCodes() {
  await submitPassword();
  await screen.findByTestId('qr');
  type(m['me.two_factor.setup_code_label'](), '123456');
  fireEvent.click(button(m['me.two_factor.setup_confirm']()));
  await screen.findByText('CODE-0');
}

const assertNothingPersisted = () => {
  const stored = JSON.stringify([{ ...localStorage }, { ...sessionStorage }, document.cookie, window.location.href]);
  for (const secret of [SECRET, 'CODE-0', 'secret-password']) expect(stored).not.toContain(secret);
};

describe('TwoFactorSection states', () => {
  const enable = () => queryButton(m['me.two_factor.enable']());
  const regenerate = () => queryButton(m['me.two_factor.regenerate']());
  const disable = () => queryButton(m['me.two_factor.disable']());

  it('offers to enable when off', async () => {
    await renderSection(OFF);
    expect(enable()).not.toBeNull();
  });

  it('explains a missing encryption key instead', async () => {
    await renderSection({ ...OFF, encryptionAvailable: false });
    expect(screen.getByText(m['me.two_factor.encryption_blocked_person']())).toBeTruthy();
    expect(screen.getByText(m['me.two_factor.encryption_blocked_operator']())).toBeTruthy();
    expect(enable()).toBeNull();
  });

  it('warns about unconfirmed codes', async () => {
    await renderSection({ ...ON, backupCodesConfirmed: false });
    expect(screen.getByText(m['me.two_factor.codes_unconfirmed']())).toBeTruthy();
    expect(regenerate()).not.toBeNull();
  });

  it('shows the confirmed state', async () => {
    await renderSection(ON);
    expect(screen.getByText(m['me.two_factor.status_on']())).toBeTruthy();
    expect(screen.getByText(m['me.two_factor.codes_remaining']({ count: 10 }))).toBeTruthy();
    expect(screen.queryByText(m['me.two_factor.codes_unconfirmed']())).toBeNull();
    expect(screen.queryByText(m['me.two_factor.codes_low']())).toBeNull();
    expect(regenerate()).not.toBeNull();
    expect(disable()).not.toBeNull();
  });

  it('asks for new codes when few are left', async () => {
    await renderSection({ ...ON, backupCodesRemaining: 3 });
    expect(screen.getByText(m['me.two_factor.codes_low']())).toBeTruthy();
  });

  it('explains that it does not apply to an account without a password', async () => {
    await renderSection({ ...OFF, hasPassword: false });
    expect(screen.getByText(m['me.two_factor.federated_body']())).toBeTruthy();
    expect(enable()).toBeNull();
  });

  it('sends an enabled account without a password to the operator', async () => {
    await renderSection({ ...ON, hasPassword: false });
    expect(screen.getByText(m['me.two_factor.operator_only']())).toBeTruthy();
    expect([enable(), regenerate(), disable()]).toEqual([null, null, null]);
  });
});

describe('enabling', () => {
  it('shows the QR code only after the password, then announces success after the acknowledgement', async () => {
    await renderSection();
    expect(screen.queryByTestId('qr')).toBeNull();
    fireEvent.click(button(m['me.two_factor.enable']()));
    expect(document.activeElement).toBe(screen.getByLabelText(m['me.two_factor.password_label']()));
    type(m['me.two_factor.password_label'](), 'secret-password');
    fireEvent.submit(screen.getByLabelText(m['me.two_factor.password_label']()).closest('form')!);

    expect((await screen.findByTestId('qr')).getAttribute('data-value')).toBe(URI);
    expect(screen.getByRole('img', { name: m['me.two_factor.qr_label']() })).toBeTruthy();
    expect(screen.getByText(SECRET)).toBeTruthy();
    expect(screen.getByRole('dialog').innerHTML).not.toMatch(/data:|blob:/);

    type(m['me.two_factor.setup_code_label'](), '123456');
    fireEvent.click(button(m['me.two_factor.setup_confirm']()));
    await screen.findByText('CODE-0');
    expect(screen.getAllByRole('listitem')).toHaveLength(10);
    expect(screen.queryByText(m['me.two_factor.enabled_done']())).toBeNull();
    assertNothingPersisted();

    // Only the dialog's own buttons close it while the codes are shown.
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    fireEvent.pointerDown(document.body);
    expect(screen.getByText('CODE-0')).toBeTruthy();
    expect(screen.queryByText(m['common.close'](), { selector: 'button > .sr-only' })).toBeNull();
    expect(button(m['me.two_factor.codes_close']()).tabIndex).toBe(0);

    fireEvent.click(button(m['me.two_factor.codes_acknowledge']()));
    expect(await screen.findByText(m['me.two_factor.enabled_done']())).toBeTruthy();
    expect(api.acknowledge.mock.calls[0][0]).toEqual({ json: { backupCodesGeneratedAt: 'g1' } });
    expect(screen.queryByText('CODE-0')).toBeNull();
  });

  it('keeps the warning when the codes are closed without acknowledging, and forgets them', async () => {
    await renderSection();
    await showCodes();
    fireEvent.click(button(m['me.two_factor.codes_close']()));

    expect(await screen.findByText(m['me.two_factor.codes_unconfirmed']())).toBeTruthy();
    expect(screen.queryByText('CODE-0')).toBeNull();
    expect(screen.queryByText(m['me.two_factor.enabled_done']())).toBeNull();
    expect(button(m['me.two_factor.regenerate']())).toBeTruthy();
    assertNothingPersisted();
  });

  it('returns focus to the enable button, or to the card once enabling has removed it', async () => {
    await renderSection();
    const opener = button(m['me.two_factor.enable']());
    fireEvent.click(opener);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(opener));

    await showCodes();
    fireEvent.click(button(m['me.two_factor.codes_close']()));
    const card = (await screen.findByText(m['me.two_factor.status_on']())).closest('[tabindex="-1"]');
    await waitFor(() => expect(document.activeElement).toBe(card));
  });

  it('drops the pending request and the secrets when the dialog is closed', async () => {
    await renderSection();
    await submitPassword();
    await screen.findByTestId('qr');
    let signal: AbortSignal | undefined;
    api.confirm.mockImplementation((_input, options: { init: { signal: AbortSignal } }) => {
      signal = options.init.signal;
      return new Promise(() => {});
    });
    type(m['me.two_factor.setup_code_label'](), '123456');
    fireEvent.click(button(m['me.two_factor.setup_confirm']()));
    fireEvent.click(button(m['common.close']()));

    expect(signal?.aborted).toBe(true);
    expect(screen.queryByTestId('qr')).toBeNull();
    fireEvent.click(button(m['me.two_factor.enable']()));
    expect(screen.queryByText(SECRET)).toBeNull();
  });

  it.each([
    ['AUTH_REQUEST_REJECTED', 403, () => [m['me.two_factor.origin_blocked_person'](), m['errors.auth_request_rejected']()]],
    ['TWO_FACTOR_ENCRYPTION_UNAVAILABLE', 503, () => [m['me.two_factor.encryption_blocked_person'](), m['me.two_factor.encryption_blocked_operator']()]],
  ])('explains %s without drawing a QR code', async (code, status, lines) => {
    api.setup.mockResolvedValue(makeApiResponse(status, { error: { code, message: 'no' } }));
    await renderSection();
    await submitPassword();
    for (const line of lines()) expect(await screen.findByText(line)).toBeTruthy();
    expect(screen.queryByTestId('qr')).toBeNull();
  });
});

describe('changing an enabled account', () => {
  async function submitFactor(action: string, submit: string, code: string) {
    fireEvent.click(button(action));
    type(m['me.two_factor.password_label'](), 'secret-password');
    type(m['me.two_factor.factor_code_label'](), code);
    fireEvent.click(button(submit));
  }

  it('names the list of backup codes for screen readers', async () => {
    await renderSection();
    await submitPassword();
    await screen.findByTestId('qr');
    type(m['me.two_factor.setup_code_label'](), '123456');
    fireEvent.click(button(m['me.two_factor.setup_confirm']()));
    expect(await screen.findByRole('list', { name: m['me.two_factor.codes_heading']() })).toBeInTheDocument();
  });

  it('stops before the QR code when the sign-in cookie did not come back', async () => {
    api.setup.mockResolvedValue(makeApiResponse(409, { error: { code: 'TWO_FACTOR_COOKIE_BLOCKED', message: 'no' } }));
    await renderSection();
    await submitPassword();
    expect(await screen.findByText(m['errors.two_factor_cookie_blocked']())).toBeInTheDocument();
    expect(screen.queryByTestId('qr')).not.toBeInTheDocument();
  });

  it('turns it off and leaves with a full navigation', async () => {
    api.disable.mockResolvedValue(makeApiResponse(200, { disabled: true }));
    await renderSection(ON);
    await submitFactor(m['me.two_factor.disable'](), m['me.two_factor.disable_confirm'](), '123456');

    await waitFor(() => expect(assign).toHaveBeenCalledWith('/login?notice=two_factor_disabled'));
    expect(api.disable.mock.calls[0][0]).toEqual({ json: { password: 'secret-password', method: 'totp', code: '123456' } });
    expect(api.clearTokens).toHaveBeenCalledTimes(1);
    expect(api.push).not.toHaveBeenCalled();
  });

  it('regenerates with a backup code, shows the new set and acknowledges it', async () => {
    api.regenerate.mockResolvedValue(makeApiResponse(200, ISSUED));
    await renderSection(ON);
    fireEvent.click(button(m['me.two_factor.regenerate']()));
    type(m['me.two_factor.password_label'](), 'secret-password');
    fireEvent.click(button(m['me.two_factor.factor_use_backup']()));
    type(m['me.two_factor.factor_backup_label'](), 'OLD-CODE');
    fireEvent.click(button(m['me.two_factor.regenerate_confirm']()));

    await screen.findByText('CODE-0');
    expect(api.regenerate.mock.calls[0][0]).toEqual({ json: { password: 'secret-password', method: 'backup_code', code: 'OLD-CODE' } });
    expect(screen.getAllByRole('listitem')).toHaveLength(10);
    fireEvent.click(button(m['me.two_factor.codes_acknowledge']()));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it.each([
    ['regenerate', () => m['me.two_factor.regenerate']()],
    ['disable', () => m['me.two_factor.disable']()],
  ])('returns focus to the %s button when its dialog is closed', async (_name, label) => {
    await renderSection(ON);
    const opener = button(label());
    fireEvent.click(opener);
    fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });

  it('adds no animation of its own', async () => {
    await renderSection(ON);
    fireEvent.click(button(m['me.two_factor.disable']()));
    const inside = screen.getByRole('dialog').querySelectorAll('[class*="animate-"]');
    expect(inside).toHaveLength(0);
  });
});

describe('TwoFactorSection and passkeys', () => {
  const withKeys = (count: number) => {
    api.capability.mockResolvedValue(makeApiResponse(200, { available: true, rpId: 'localhost', origin: window.location.origin }));
    api.passkeys.mockResolvedValue(makeApiResponse(200, { passkeys: Array.from({ length: count }, (_, i) => ({ id: `${i}` })) }));
  };

  it('says registered keys keep working, on the code step and after enabling, with a link to the card', async () => {
    withKeys(1);
    const heading = document.createElement('div');
    heading.tabIndex = -1;
    document.body.appendChild(heading);
    registerPasskeysHeading(heading);
    await renderSection(OFF);
    await showCodes();
    fireEvent.click(button(m['me.two_factor.codes_acknowledge']()));
    await waitFor(() => expect(screen.getByRole('link', { name: m['passkey.s45']() })).toBeInTheDocument());
    expect(screen.getByText(m['passkey.s44']())).toBeInTheDocument();

    fireEvent.click(screen.getByRole('link', { name: m['passkey.s45']() }));
    expect(heading).toHaveFocus();
    registerPasskeysHeading(null);
    heading.remove();
  });

  it('shows the notice on the code step', async () => {
    withKeys(1);
    await renderSection(OFF);
    await waitFor(() => expect(api.passkeys).toHaveBeenCalled());
    await submitPassword();
    await screen.findByTestId('qr');

    expect(screen.getByText(m['passkey.s44']())).toBeInTheDocument();
  });

  it.each([
    ['there is no key', () => withKeys(0)],
    ['passkeys cannot be used here', () => {}],
  ])('says nothing when %s', async (_label, arrange) => {
    arrange();
    await renderSection(OFF);
    await submitPassword();
    await screen.findByTestId('qr');

    expect(screen.queryByText(m['passkey.s44']())).toBeNull();
    expect(screen.queryByRole('link', { name: m['passkey.s45']() })).toBeNull();
  });
});

describe('while two-step verification is required', () => {
  const REQUIRED_ON = { ...ON, required: true };
  const openReset = () => fireEvent.click(button(m['me.two_factor.reset_app']()));
  const confirmFactor = (submit: string) => {
    type(m['me.two_factor.password_label'](), 'secret-password');
    type(m['me.two_factor.factor_code_label'](), '123456');
    fireEvent.click(button(submit));
  };

  it('offers to set the app up again instead of turning it off', async () => {
    await renderSection(REQUIRED_ON);
    expect(screen.getByText(m['me.two_factor.required_note']())).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: m['me.two_factor.disable']() })).toBeNull();
    openReset();
    expect(screen.getByText(m['me.two_factor.reset_app_body']())).toBeInTheDocument();
  });

  it('keeps the ordinary enable button while not yet enabled', async () => {
    await renderSection({ ...OFF, required: true });
    expect(screen.queryByText(m['me.two_factor.required_note']())).toBeNull();
    expect(screen.queryByRole('button', { name: m['me.two_factor.reset_app']() })).toBeNull();
    expect(button(m['me.two_factor.enable']())).toBeInTheDocument();
  });

  it('removes it with replace and leaves for the sign-in screen that says so', async () => {
    api.disable.mockResolvedValue(makeApiResponse(200, { disabled: true }));
    await renderSection(REQUIRED_ON);
    openReset();
    confirmFactor(m['me.two_factor.reset_app_confirm']());

    await waitFor(() => expect(assign).toHaveBeenCalledWith('/login?notice=two_factor_reset'));
    expect(api.disable.mock.calls[0][0]).toEqual({ json: { password: 'secret-password', method: 'totp', code: '123456', replace: true } });
  });

  it('says why a screen older than the requirement is refused, and reads the status again', async () => {
    api.disable.mockResolvedValue(makeApiResponse(409, { error: { code: 'TWO_FACTOR_REQUIRED', message: 'server text' } }));
    await renderSection(ON);
    fireEvent.click(button(m['me.two_factor.disable']()));
    current = REQUIRED_ON;
    confirmFactor(m['me.two_factor.disable_confirm']());

    expect(await screen.findByText(m['errors.two_factor_required']())).toBeInTheDocument();
    await waitFor(() => expect(screen.getByText(m['me.two_factor.reset_app_body']())).toBeInTheDocument());
    expect(assign).not.toHaveBeenCalled();
  });
});
