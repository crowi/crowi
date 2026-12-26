import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as m from '@paraglide/messages.js';

const { verifyTwoFactor } = vi.hoisted(() => ({ verifyTwoFactor: vi.fn() }));
vi.mock('@/lib/auth-login', () => ({ verifyTwoFactor }));

import { TwoFactorCodeForm, type TwoFactorCodeFormProps } from './two-factor-code-form';

const onVerified = vi.fn();
const onRestart = vi.fn();

const renderForm = (props: Partial<TwoFactorCodeFormProps> = {}) =>
  render(<TwoFactorCodeForm challengeToken="t" methods={['totp', 'backup_code']} expiresIn={300} onVerified={onVerified} onRestart={onRestart} {...props} />);

const codeInput = () => screen.getByLabelText(m['two_factor.code_label']()) as HTMLInputElement;

const submit = async (value: string) => {
  fireEvent.change(codeInput(), { target: { value } });
  await act(async () => {
    fireEvent.submit(codeInput().closest('form')!);
  });
};

beforeEach(() => {
  verifyTwoFactor.mockReset();
  onVerified.mockReset();
  onRestart.mockReset();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('TwoFactorCodeForm inputs', () => {
  it('asks for the authenticator code in a single focused one-time-code input', () => {
    const { container } = renderForm();

    const input = codeInput();
    expect(container.querySelectorAll('input')).toHaveLength(1);
    expect(input).toHaveAttribute('type', 'text');
    expect(input).toHaveAttribute('inputmode', 'numeric');
    expect(input).toHaveAttribute('autocomplete', 'one-time-code');
    expect(input).toHaveAttribute('maxlength', '6');
    expect(input).toHaveAttribute('pattern', '\\d{6}');
    expect(input).toHaveFocus();
    expect(input).toHaveClass('w-full', 'min-w-0');
  });

  it('describes the input with text placed above it', () => {
    renderForm();

    const input = codeInput();
    const help = document.getElementById(input.getAttribute('aria-describedby')!)!;
    expect(help).toHaveTextContent(m['two_factor.code_help']());
    expect(help.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('switches to a backup code input and keeps focus on it', () => {
    renderForm();

    fireEvent.click(screen.getByRole('button', { name: m['two_factor.use_backup_code']() }));

    const input = screen.getByLabelText(m['two_factor.backup_code_label']());
    expect(input).toHaveAttribute('autocomplete', 'off');
    expect(input).toHaveAttribute('maxlength', '64');
    expect(input).not.toHaveAttribute('pattern');
    expect(input).toHaveFocus();
  });

  it('adds no animation or transition of its own around the step', () => {
    const { container } = renderForm();

    const own = [...container.querySelectorAll('div, p, h2, form')];
    for (const element of [container.firstElementChild!, ...own]) {
      expect(element.getAttribute('class') ?? '').not.toMatch(/animate-|transition/);
    }
  });
});

describe('TwoFactorCodeForm full-width input', () => {
  const sentCode = () => verifyTwoFactor.mock.calls[0][0].code;
  beforeEach(() => verifyTwoFactor.mockResolvedValue({ kind: 'authenticated', username: 'alice' }));

  it('sends full-width digits as half-width ones', async () => {
    renderForm();
    await submit('１２３４５６');
    expect(sentCode()).toBe('123456');
  });

  it('leaves the text alone while it is being composed, and converts it when that ends', async () => {
    renderForm();
    fireEvent.compositionStart(codeInput());
    fireEvent.input(codeInput(), { target: { value: '１２３４５６' }, isComposing: true });
    expect(codeInput().value).toBe('１２３４５６');

    fireEvent.compositionEnd(codeInput());
    expect(codeInput().value).toBe('123456');
  });

  it('converts a full-width backup code', async () => {
    renderForm({ methods: ['backup_code'] });
    const input = screen.getByLabelText(m['two_factor.backup_code_label']());
    fireEvent.change(input, { target: { value: 'ＡＢＣＤ－２３４５' } });
    expect(input).toHaveValue('ABCD-2345');
  });
});

describe('TwoFactorCodeForm results', () => {
  it('reports the verified username', async () => {
    verifyTwoFactor.mockResolvedValue({ kind: 'authenticated', username: 'alice' });
    renderForm();

    await submit('123456');

    expect(onVerified).toHaveBeenCalledWith('alice');
  });

  it.each([
    m['errors.two_factor_invalid'](),
    m['errors.auth_request_rejected'](),
  ])('shows the returned message in an alert and stays on the step: %s', async (message) => {
    verifyTwoFactor.mockResolvedValue({ kind: 'error', message });
    renderForm();

    await submit('000000');

    expect(screen.getByRole('alert')).toHaveTextContent(message);
    expect(codeInput()).toBeInTheDocument();
    expect(onRestart).not.toHaveBeenCalled();
    expect(document.body.textContent).not.toMatch(/残り/);
  });

  it('restarts with reason "user" from the password screens', () => {
    renderForm();

    fireEvent.click(screen.getByRole('button', { name: m['two_factor.start_over']() }));

    expect(onRestart).toHaveBeenCalledWith('user');
  });

  it('offers the sign-in page instead of starting over when there is no password step', () => {
    renderForm({ restart: 'signin' });

    expect(screen.queryByRole('button', { name: m['two_factor.start_over']() })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: m['auth.common.back_to_signin']() })).toHaveAttribute('href', '/login');
  });

  it('reports expiry once after expiresIn seconds', () => {
    vi.useFakeTimers();
    renderForm({ expiresIn: 300 });

    act(() => vi.advanceTimersByTime(299_000));
    expect(onRestart).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(600_000));

    expect(onRestart).toHaveBeenCalledTimes(1);
    expect(onRestart).toHaveBeenCalledWith('expired');
  });
});
