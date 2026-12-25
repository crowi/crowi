import { m } from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkToken } from '@/lib/test-utils/mocks';
import {
  assertionResponse,
  capabilityHere,
  errorBody,
  fakeApi,
  json,
  passkey,
  registrationResponse,
  signInAs,
  statusBody,
  stubPasskeySupport,
  tokenPair,
} from '@/lib/test-utils/passkeys';

const webauthn = vi.hoisted(() => ({ startAuthentication: vi.fn(), startRegistration: vi.fn(), cancelCeremony: vi.fn() }));
vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: webauthn.startAuthentication,
  startRegistration: webauthn.startRegistration,
  WebAuthnAbortService: { cancelCeremony: webauthn.cancelCeremony },
}));
const handlers = vi.hoisted(() => ({ setServerError: vi.fn(), setNetworkError: vi.fn(), setConnected: vi.fn() }));
vi.mock('@/lib/connection-error-ref', () => ({ getConnectionErrorHandlers: () => handlers, setConnectionErrorHandlers: () => {} }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn(), replace: vi.fn() }), usePathname: () => '/me' }));

import { Providers } from '@/lib/providers';
import { PasskeySection } from './passkey-section';

const OWNER = 'user-a';
const LIST = '/api/me/passkeys';
const START = '/api/me/passkeys/registration/start';
const AUTHORIZE = '/api/me/passkeys/registration/authorize';
const FINISH = '/api/me/passkeys/registration/finish';
const CANCEL = '/api/me/passkeys/registration/cancel';
const CAPABILITY = '/api/auth/passkeys/capability';
const LOGIN = '/api/auth/login';
const ID_1 = '11111111-1111-4111-8111-111111111111';
const ID_2 = '22222222-2222-4222-8222-222222222222';
const TOKEN = 'A'.repeat(43);

const startBody = { intentToken: TOKEN, expiresIn: 300, proofOptions: null, totpEnabled: false };
const authorizeBody = { authorization: TOKEN, expiresIn: 300, options: { challenge: 'c' } };
const mutation = (passkeys: unknown[], userId = OWNER) => ({ ...tokenPair(userId, 9), passkeys });

let keys = [passkey(ID_1, 'Laptop')];
let routes: Parameters<typeof fakeApi>[0];
let server: ReturnType<typeof fakeApi>;
let status: Record<string, unknown> = {};

const renderSection = (ownerId = OWNER) => {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <PasskeySection ownerId={ownerId} currentEmail="alice@example.com" />
    </QueryClientProvider>,
  );
  return { ...view, client };
};

const loaded = async (name = 'Laptop') => {
  const view = renderSection();
  await screen.findByText(name);
  return view;
};

const button = (name: string | RegExp) => screen.getByRole('button', { name });
const queryButton = (name: string) => screen.queryByRole('button', { name });
const click = async (name: string) => {
  await act(async () => {
    fireEvent.click(button(name));
  });
};
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const submitForm = async (input: HTMLElement) => {
  await act(async () => {
    fireEvent.submit(input.closest('form')!);
  });
};

const signInElsewhere = () =>
  act(async () => {
    localStorage.setItem('accessToken', mkToken(OWNER, 'access', 7));
    window.dispatchEvent(new StorageEvent('storage', { key: 'accessToken' }));
  });

const openAdd = async () => {
  await click(m['passkey.s12']());
  await screen.findByLabelText(m['me.two_factor.password_label']());
};
const provePassword = async (password = 'pw') => {
  type(m['me.two_factor.password_label'](), password);
  await submitForm(screen.getByLabelText(m['me.two_factor.password_label']()));
};
const toName = async () => {
  await openAdd();
  await provePassword();
  return screen.findByLabelText(m['passkey.s15.label']());
};
const save = () => click(m['passkey.s15.save']());

beforeEach(() => {
  signInAs(OWNER);
  stubPasskeySupport();
  keys = [passkey(ID_1, 'Laptop')];
  status = {};
  webauthn.startRegistration.mockReset().mockResolvedValue(registrationResponse);
  webauthn.startAuthentication.mockReset().mockResolvedValue(assertionResponse);
  webauthn.cancelCeremony.mockReset();
  handlers.setServerError.mockReset();
  handlers.setNetworkError.mockReset();
  routes = {
    [`GET ${CAPABILITY}`]: () => json(capabilityHere()),
    [`GET ${LIST}`]: () => json(statusBody(keys, status)),
    [`POST ${START}`]: () => json(startBody),
    [`POST ${AUTHORIZE}`]: () => json(authorizeBody),
    [`POST ${CANCEL}`]: () => json(null, 204),
    [`POST ${FINISH}`]: () => {
      keys = [...keys, passkey(ID_2, 'Passkey')];
      return json(mutation(keys));
    },
    [`PATCH ${LIST}/${ID_1}`]: (r) => json(passkey(ID_1, (r.body as { name: string }).name)),
    [`DELETE ${LIST}/${ID_1}`]: () => {
      keys = keys.filter((k) => k.id !== ID_1);
      return json(mutation(keys));
    },
    'POST /api/auth/logout': () => json({}),
    'GET /api/auth/me': () => json({ user: { id: OWNER } }),
  };
  server = fakeApi(routes);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
  window.history.replaceState({}, '', '/');
});

describe('PasskeySection states', () => {
  it('lists name, dates, other relying party and the count, newest first', async () => {
    keys = [
      passkey(ID_1, 'Old', { createdAt: '2025-01-01T00:00:00.000Z', lastUsedAt: '2025-06-01T10:00:00.000Z' }),
      passkey(ID_2, 'New', { rpId: 'other.example', usableHere: false, createdAt: '2026-05-01T00:00:00.000Z' }),
    ];
    await loaded('New');

    const rows = screen.getAllByRole('listitem');
    expect(rows.map((row) => within(row).getAllByRole('paragraph')[0].textContent)).toEqual(['New', 'Old']);
    expect(within(rows[0]).getByText(m['passkey.s06.never']())).toBeInTheDocument();
    expect(within(rows[0]).getByText(m['passkey.s07']({ rpId: 'other.example' }))).toBeInTheDocument();
    expect(within(rows[1]).queryByText(m['passkey.s06.never']())).toBeNull();
    expect(screen.getByText(m['passkey.s04']({ count: 2 }))).toBeInTheDocument();
    expect(button(m['passkey.s18.rename_named']({ name: 'Old' }))).toBeEnabled();
  });

  it.each([
    ['an empty list', { keys: 0 }, m['passkey.s03']()],
    ['the limit of ten', { keys: 10 }, m['passkey.s05']()],
  ])('explains %s', async (_label, { keys: count }, text) => {
    keys = Array.from({ length: count }, (_, i) => passkey(`${i}${ID_1.slice(1)}`, `Key ${i}`));
    renderSection();

    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(button(m['passkey.s12']())).toHaveProperty('disabled', count === 10);
  });

  it('asks for a password before adding and keeps management', async () => {
    status = { hasPassword: false };
    await loaded();
    expect(screen.getByText(m['passkey.s08']())).toBeInTheDocument();
    expect(button(m['passkey.s12']())).toBeDisabled();
    expect(button(m['passkey.s18.remove_named']({ name: 'Laptop' }))).toBeEnabled();
  });

  it('still manages keys in a browser without passkeys, but cannot add', async () => {
    stubPasskeySupport(false);
    await loaded();

    expect(screen.getByText(m['passkey.s09']())).toBeInTheDocument();
    expect(button(m['passkey.s12']())).toBeDisabled();
    expect(button(m['passkey.s18.rename_named']({ name: 'Laptop' }))).toBeEnabled();
  });

  it('reads no list where the address cannot use passkeys', async () => {
    routes[`GET ${CAPABILITY}`] = () => json({ available: false, reason: 'INSECURE_ORIGIN' });
    renderSection();

    expect(await screen.findByText(m['passkey.s10']())).toBeInTheDocument();
    expect(queryButton(m['passkey.s12']())).toBeNull();
    expect(server.sent('GET', LIST)).toHaveLength(0);
  });

  it('lists but offers nothing where local sign-in is off', async () => {
    routes[`GET ${CAPABILITY}`] = () => json({ available: false, reason: 'LOCAL_SIGN_IN_DISABLED' });
    status = { localSignInAllowed: false };
    await loaded();

    expect(screen.getByText(m['passkey.s11']())).toBeInTheDocument();
    expect(button(m['passkey.s12']())).toBeDisabled();
    expect(queryButton(m['passkey.s18.rename_named']({ name: 'Laptop' }))).toBeNull();
    expect(queryButton(m['passkey.s18.remove_named']({ name: 'Laptop' }))).toBeNull();
  });

  it.each([
    ['the capability answers 503', `GET ${CAPABILITY}`, () => json(errorBody('PASSKEY_UNAVAILABLE'), 503)],
    ['the capability cannot be reached', `GET ${CAPABILITY}`, () => Promise.reject(new TypeError('offline'))],
  ])('keeps the connection dialog quiet when %s', async (_label, route, handler) => {
    routes[route] = handler;
    render(
      <Providers>
        <PasskeySection ownerId={OWNER} currentEmail="alice@example.com" />
      </Providers>,
    );

    expect(await screen.findByText(m['passkey.s49']())).toBeInTheDocument();
    expect(server.sent('GET', LIST)).toHaveLength(0);
    expect(handlers.setServerError).not.toHaveBeenCalled();
    expect(handlers.setNetworkError).not.toHaveBeenCalled();
  });

  it('keeps the connection dialog quiet when the list answers 503, and offers a reload', async () => {
    routes[`GET ${LIST}`] = () => json(errorBody('PASSKEY_UNAVAILABLE'), 503);
    render(
      <Providers>
        <PasskeySection ownerId={OWNER} currentEmail="alice@example.com" />
      </Providers>,
    );

    expect(await screen.findByText(m['passkey.s33.failed']())).toBeInTheDocument();
    expect(button(m['passkey.s33.reload']())).toBeInTheDocument();
    expect(handlers.setServerError).not.toHaveBeenCalled();
  });
});

describe('adding a passkey', () => {
  it('proves the password, creates, names and saves', async () => {
    await loaded();
    const name = await toName();
    expect(name).toHaveValue(m['passkey.s34']());
    expect(name).toHaveFocus();
    expect(server.sent('POST', AUTHORIZE)[0].body).toEqual({ intentToken: TOKEN, proof: { kind: 'password', password: 'pw' } });
    expect(localStorage.getItem('accessToken')).toBe(mkToken(OWNER, 'access'));

    type(m['passkey.s15.label'](), '  My key  ');
    await save();

    expect(await screen.findByRole('button', { name: m['passkey.s35.close']() })).toHaveFocus();
    expect(server.sent('POST', FINISH)[0].body).toMatchObject({ name: 'My key', authorization: TOKEN });
    expect(localStorage.getItem('accessToken')).toBe(mkToken(OWNER, 'access', 9));
    expect(screen.getAllByText(m['passkey.s16']()).length).toBeGreaterThan(0);
    await click(m['passkey.s35.close']());
    expect(await screen.findByText(m['passkey.s04']({ count: 2 }))).toBeInTheDocument();
    expect(server.sent('POST', CANCEL)).toHaveLength(0);
    const stored = JSON.stringify([{ ...localStorage }, { ...sessionStorage }, window.location.href]);
    expect(stored).not.toContain('pw"');
    expect(stored).not.toContain(TOKEN);
  });

  it('asks for the second factor, and can switch to a backup code', async () => {
    routes[`POST ${START}`] = () => json({ ...startBody, totpEnabled: true });
    await loaded();
    await openAdd();
    await click(m['me.two_factor.factor_use_backup']());
    type(m['me.two_factor.factor_backup_label'](), 'AAAA-BBBB');
    await provePassword();

    await screen.findByLabelText(m['passkey.s15.label']());
    expect(server.sent('POST', AUTHORIZE)[0].body).toEqual({
      intentToken: TOKEN,
      proof: { kind: 'password', password: 'pw', factor: { method: 'backup_code', code: 'AAAA-BBBB' } },
    });
  });

  it('proves the second factor with an authenticator app code', async () => {
    routes[`POST ${START}`] = () => json({ ...startBody, totpEnabled: true });
    await loaded();
    await openAdd();
    type(m['me.two_factor.factor_code_label'](), '123456');
    await provePassword();

    await screen.findByLabelText(m['passkey.s15.label']());
    expect(server.sent('POST', AUTHORIZE)[0].body).toEqual({
      intentToken: TOKEN,
      proof: { kind: 'password', password: 'pw', factor: { method: 'totp', code: '123456' } },
    });
  });

  it('proves with an existing passkey without signing in, and passes the exclude list on', async () => {
    routes[`POST ${START}`] = () => json({ ...startBody, proofOptions: { challenge: 'p' } });
    routes[`POST ${AUTHORIZE}`] = () => json({ ...authorizeBody, options: { challenge: 'c', excludeCredentials: [{ id: 'x', type: 'public-key' }] } });
    await loaded();
    await openAdd();
    expect(screen.getByText(m['passkey.s13']())).toBeInTheDocument();
    await click(m['passkey.s14.proof']());

    await screen.findByLabelText(m['passkey.s15.label']());
    expect(server.sent('POST', AUTHORIZE)[0].body).toMatchObject({ proof: { kind: 'passkey' } });
    expect(webauthn.startAuthentication).toHaveBeenCalledWith({ optionsJSON: { challenge: 'p' }, useBrowserAutofill: false });
    expect(webauthn.startRegistration).toHaveBeenCalledWith({
      optionsJSON: { challenge: 'c', excludeCredentials: [{ id: 'x', type: 'public-key' }] },
      useAutoRegister: false,
    });
  });

  it('refuses a passkey proof that names no account, without sending it', async () => {
    routes[`POST ${START}`] = () => json({ ...startBody, proofOptions: { challenge: 'p' } });
    webauthn.startAuthentication.mockResolvedValue({ ...assertionResponse, response: { ...assertionResponse.response, userHandle: undefined } });
    await loaded();
    await openAdd();
    await click(m['passkey.s14.proof']());

    expect(await screen.findByText(m['passkey.s26']())).toBeInTheDocument();
    expect(server.sent('POST', AUTHORIZE)).toHaveLength(0);
  });

  it.each([
    ['CURRENT_PASSWORD_INVALID', m['errors.current_password_invalid']()],
    ['TWO_FACTOR_CODE_INVALID', m['errors.two_factor_code_invalid']()],
    ['TWO_FACTOR_CONFIRMATION_REQUIRED', m['errors.two_factor_confirmation_required']()],
  ])('starts again with a new proof after %s', async (code, text) => {
    routes[`POST ${AUTHORIZE}`] = () => json(errorBody(code), 400);
    await loaded();
    await openAdd();
    await provePassword();

    await waitFor(() => expect(server.sent('POST', START)).toHaveLength(2));
    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.getByLabelText(m['me.two_factor.password_label']())).toHaveValue('');
  });

  it.each([
    ['PASSKEY_LIMIT_REACHED', 409, m['passkey.s05']()],
    ['PASSKEY_UNAVAILABLE', 503, m['passkey.s49']()],
    ['TWO_FACTOR_ENCRYPTION_UNAVAILABLE', 503, `${m['me.two_factor.encryption_blocked_person']()} ${m['me.two_factor.encryption_blocked_operator']()}`],
    ['FORBIDDEN', 403, m['errors.unknown']()],
  ])('stops and words %s', async (code, statusCode, text) => {
    routes[`POST ${START}`] = () => json(errorBody(code), statusCode);
    await loaded();
    await click(m['passkey.s12']());

    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(text)).toBeInTheDocument();
    expect(server.sent('POST', START)).toHaveLength(1);
  });

  it('leaves an ended session to the usual sign-in handling and does not send the request again', async () => {
    routes[`POST ${START}`] = () => json(errorBody('AUTHENTICATION_REQUIRED'), 401);
    routes['POST /api/auth/refresh'] = () => json(errorBody('AUTHENTICATION_REQUIRED'), 401);
    const expired = vi.fn();
    window.addEventListener('auth:session-expired', expired);
    await loaded();
    await click(m['passkey.s12']());

    await waitFor(() => expect(expired).toHaveBeenCalled());
    expect(server.sent('POST', START)).toHaveLength(1);
    window.removeEventListener('auth:session-expired', expired);
  });

  it.each([
    ['the same authenticator', 'InvalidStateError', m['passkey.s24']()],
    ['a refusal by the browser', 'NotAllowedError', m['passkey.s37']()],
    ['an abort', 'AbortError', m['passkey.s22']()],
  ])('offers to start again after %s', async (_label, name, text) => {
    webauthn.startRegistration.mockRejectedValue(Object.assign(new Error('authenticator text'), { name }));
    await loaded();
    await openAdd();
    await provePassword();

    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByText('authenticator text')).toBeNull();
    expect(server.sent('POST', FINISH)).toHaveLength(0);
    expect(server.sent('POST', CANCEL)).toHaveLength(1);
    await click(m['passkey.s35.restart']());
    await screen.findByLabelText(m['me.two_factor.password_label']());
    expect(screen.getByText('Laptop')).toBeInTheDocument();
  });

  it('says so when the duplicate is refused by the server, keeps the old key and notes the unfinished one', async () => {
    routes[`POST ${FINISH}`] = () => json(errorBody('PASSKEY_DUPLICATE'), 409);
    await loaded();
    await toName();
    await save();

    expect(await screen.findByText(m['passkey.s24']())).toBeInTheDocument();
    expect(screen.getByText(m['passkey.s48']())).toBeInTheDocument();
    expect(button(m['passkey.s33.reload']())).toBeInTheDocument();
  });

  it('notes on the card that a created passkey was never sent when the dialog closes', async () => {
    await loaded();
    await toName();
    await click('Close');

    expect(await screen.findByText(m['passkey.s48']())).toBeInTheDocument();
    expect(server.sent('POST', FINISH)).toHaveLength(0);
    expect(server.sent('POST', CANCEL)).toHaveLength(1);
  });

  it('ends the attempt after five minutes, and ignores a longer authorize expiry', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    routes[`POST ${AUTHORIZE}`] = () => json({ ...authorizeBody, expiresIn: 9000 });
    await loaded();
    await toName();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(301_000);
    });

    expect(screen.getByText(m['passkey.s23']())).toBeInTheDocument();
    expect(screen.getByText(m['passkey.s48']())).toBeInTheDocument();
    expect(server.sent('POST', FINISH)).toHaveLength(0);
    expect(webauthn.startRegistration).toHaveBeenCalledTimes(1);
  });

  it.each(['', '   ', 'a'.repeat(81), 'a\u0007b'])('rejects the name %j without sending it', async (value) => {
    await loaded();
    await toName();
    type(m['passkey.s15.label'](), value);
    await save();

    expect(screen.getByText(m['passkey.s32']())).toBeInTheDocument();
    expect(server.sent('POST', FINISH)).toHaveLength(0);
  });

  it('refreshes and resends finish once, keeping the new tokens without signing out', async () => {
    let finishes = 0;
    routes[`POST ${FINISH}`] = () => (finishes++ === 0 ? json(errorBody('AUTHENTICATION_REQUIRED'), 401) : json(mutation(keys)));
    routes['POST /api/auth/refresh'] = () => json({ ...tokenPair(OWNER, 5) });
    const expired = vi.fn();
    window.addEventListener('auth:session-expired', expired);
    await loaded();
    await toName();
    await save();

    expect(await screen.findByRole('button', { name: m['passkey.s35.close']() })).toBeInTheDocument();
    expect(server.sent('POST', FINISH)).toHaveLength(2);
    expect(localStorage.getItem('accessToken')).toBe(mkToken(OWNER, 'access', 9));
    expect(expired).not.toHaveBeenCalled();
    window.removeEventListener('auth:session-expired', expired);
  });

  it('goes on with the same intent across a silent refresh', async () => {
    let authorizes = 0;
    routes[`POST ${AUTHORIZE}`] = () => (authorizes++ === 0 ? json(errorBody('AUTHENTICATION_REQUIRED'), 401) : json(authorizeBody));
    routes['POST /api/auth/refresh'] = () => json({ ...tokenPair(OWNER, 5) });
    await loaded();
    await toName();

    expect(server.sent('POST', START)).toHaveLength(1);
    expect(server.sent('POST', AUTHORIZE).map((r) => (r.body as { intentToken: string }).intentToken)).toEqual([TOKEN, TOKEN]);
  });

  it.each(['authorize', 'finish'])('returns to proving when %s is refused after another tab signed the same account in again', async (which) => {
    routes[`POST ${which === 'authorize' ? AUTHORIZE : FINISH}`] = () => json(errorBody('PASSKEY_INTENT_INVALID'), 409);
    await loaded();
    if (which === 'authorize') await openAdd();
    else await toName();
    await signInElsewhere();
    if (which === 'authorize') await provePassword();
    else await save();

    expect(await screen.findByText(m['passkey.s26']())).toBeInTheDocument();
    await click(m['passkey.s35.restart']());
    await screen.findByLabelText(m['me.two_factor.password_label']());
  });

  it('leaves the URL alone when an unknown result arrives after the page is left', async () => {
    let fail!: (error: Error) => void;
    routes[`POST ${FINISH}`] = () => new Promise<Response>((_resolve, reject) => (fail = reject));
    const view = await loaded();
    await toName();
    await save();
    view.unmount();
    await act(async () => {
      fail(new TypeError('offline'));
    });

    expect(window.location.search).toBe('');
  });

  it('keeps the finish request running and stores its tokens after the page is left', async () => {
    let answer!: (response: Response) => void;
    routes[`POST ${FINISH}`] = () => new Promise<Response>((resolve) => (answer = resolve));
    const view = await loaded();
    await toName();
    await save();
    view.unmount();

    expect(server.sent('POST', FINISH)[0].signal?.aborted).toBe(false);
    await act(async () => {
      answer(json(mutation(keys)));
    });
    await waitFor(() => expect(localStorage.getItem('accessToken')).toBe(mkToken(OWNER, 'access', 9)));
  });
});

describe('managing passkeys', () => {
  const openRename = () => click(m['passkey.s18.rename_named']({ name: 'Laptop' }));
  const openRemove = () => click(m['passkey.s18.remove_named']({ name: 'Laptop' }));
  const confirmRename = () => click(m['passkey.s18.rename']());
  const confirmRemove = () => click(m['passkey.s18.remove']());

  it('renames without replacing the session', async () => {
    await loaded();
    await openRename();
    type(m['passkey.s15.label'](), 'Desk');
    await confirmRename();

    expect(await screen.findByText(m['passkey.s18.renamed']())).toBeInTheDocument();
    expect(screen.getByRole('list', { hidden: true })).toHaveTextContent('Desk');
    expect(localStorage.getItem('accessToken')).toBe(mkToken(OWNER, 'access'));
  });

  it('confirms before removing the last key and takes the new tokens', async () => {
    await loaded();
    await openRemove();
    expect(screen.getByText(m['passkey.s17']({ name: 'Laptop' }))).toBeInTheDocument();
    expect(server.sent('DELETE', `${LIST}/${ID_1}`)).toHaveLength(0);
    await confirmRemove();

    expect(await screen.findByText(m['passkey.s18.removed']())).toBeInTheDocument();
    expect(localStorage.getItem('accessToken')).toBe(mkToken(OWNER, 'access', 9));
    await click(m['passkey.s35.close']());
    expect(await screen.findByText(m['passkey.s03']())).toBeInTheDocument();
    expect(screen.getByText(m['passkey.s01']())).toHaveFocus();
  });

  it.each(['rename', 'remove'])('goes on with a %s after another tab signed the same account in again', async (which) => {
    await loaded();
    await (which === 'rename' ? openRename() : openRemove());
    await signInElsewhere();
    await (which === 'rename' ? confirmRename() : confirmRemove());

    expect(await screen.findByText(which === 'rename' ? m['passkey.s18.renamed']() : m['passkey.s18.removed']())).toBeInTheDocument();
  });

  const recentFirst = () => {
    let calls = 0;
    routes[`PATCH ${LIST}/${ID_1}`] = (r) =>
      calls++ === 0 ? json(errorBody('PASSKEY_RECENT_AUTH_REQUIRED'), 409) : json(passkey(ID_1, (r.body as { name: string }).name));
  };
  const askedToSignIn = async () => {
    await openRename();
    type(m['passkey.s15.label'](), 'Desk');
    await confirmRename();
    await screen.findByText(m['passkey.s20']());
  };

  it('signs in again with the password and repeats the confirmed change once', async () => {
    recentFirst();
    routes[`POST ${LOGIN}`] = () => json(tokenPair(OWNER, 6));
    await loaded();
    await askedToSignIn();
    expect(screen.getByLabelText(m['auth.login.email_label']())).toHaveAttribute('readonly');
    type(m['auth.login.password_label'](), 'pw');
    await submitForm(screen.getByLabelText(m['auth.login.password_label']()));

    expect(await screen.findByText(m['passkey.s18.renamed']())).toBeInTheDocument();
    expect(server.sent('PATCH', `${LIST}/${ID_1}`)).toHaveLength(2);
    expect(server.sent('POST', LOGIN)[0].headers.has('authorization')).toBe(false);
  });

  it('signs in again with the second factor, or with a passkey, and repeats the change', async () => {
    recentFirst();
    routes[`POST ${LOGIN}`] = () => json({ status: 'two_factor_required', methods: ['totp'], challengeToken: 't', expiresIn: 300 }, 202);
    routes['POST /api/auth/two-factor/verify'] = () => json(tokenPair(OWNER, 6));
    await loaded();
    await askedToSignIn();
    type(m['auth.login.password_label'](), 'pw');
    await submitForm(screen.getByLabelText(m['auth.login.password_label']()));
    type(m['two_factor.code_label'](), '123456');
    await submitForm(screen.getByLabelText(m['two_factor.code_label']()));

    expect(await screen.findByText(m['passkey.s18.renamed']())).toBeInTheDocument();
    expect(server.sent('PATCH', `${LIST}/${ID_1}`)).toHaveLength(2);
  });

  it('signs in again with a passkey, and asks again if the server still wants it', async () => {
    let calls = 0;
    routes[`PATCH ${LIST}/${ID_1}`] = () => (calls++ < 2 ? json(errorBody('PASSKEY_RECENT_AUTH_REQUIRED'), 409) : json(passkey(ID_1, 'Desk')));
    routes['POST /api/auth/passkeys/options'] = () => json({ challengeToken: TOKEN, expiresIn: 300, options: { challenge: 'c' } });
    routes['POST /api/auth/passkeys/verify'] = () => json(tokenPair(OWNER, 6));
    await loaded();
    await askedToSignIn();
    await click(m['passkey.s19']());

    await screen.findByText(m['passkey.s20']());
    expect(server.sent('PATCH', `${LIST}/${ID_1}`)).toHaveLength(2);
    await click(m['passkey.s19']());
    expect(await screen.findByText(m['passkey.s18.renamed']())).toBeInTheDocument();
    expect(server.sent('PATCH', `${LIST}/${ID_1}`)).toHaveLength(3);
  });

  it('refuses a passkey of another account while signing in again', async () => {
    recentFirst();
    routes['POST /api/auth/passkeys/options'] = () => json({ challengeToken: TOKEN, expiresIn: 300, options: { challenge: 'c' } });
    routes['POST /api/auth/passkeys/verify'] = () => json(tokenPair('user-b', 6));
    await loaded();
    await askedToSignIn();
    await click(m['passkey.s19']());

    expect(await screen.findByText(m['passkey.s21']())).toBeInTheDocument();
    expect(localStorage.getItem('accessToken')).toBe(mkToken(OWNER, 'access'));
  });

  it('keeps no password, proof or authorization in the caches', async () => {
    const { client } = await loaded();
    await toName();
    await save();
    await screen.findByRole('button', { name: m['passkey.s35.close']() });

    const cached = JSON.stringify([
      client
        .getQueryCache()
        .getAll()
        .map((q) => q.state.data),
      client
        .getMutationCache()
        .getAll()
        .map((mutationEntry) => mutationEntry.state),
    ]);
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    for (const secret of ['pw"', TOKEN]) expect(cached).not.toContain(secret);
  });

  it('sends a wrong password once and shows the error', async () => {
    recentFirst();
    routes[`POST ${LOGIN}`] = () => json(errorBody('INVALID_CREDENTIALS'), 401);
    await loaded();
    await askedToSignIn();
    type(m['auth.login.password_label'](), 'bad');
    await submitForm(screen.getByLabelText(m['auth.login.password_label']()));

    expect(await screen.findByText(m['errors.invalid_credentials']())).toBeInTheDocument();
    expect(server.sent('POST', LOGIN)).toHaveLength(1);
  });

  it('stores nothing for another account and says to use the one that started', async () => {
    recentFirst();
    routes[`POST ${LOGIN}`] = () => json(tokenPair('user-b', 6));
    await loaded();
    await askedToSignIn();
    type(m['auth.login.password_label'](), 'pw');
    await submitForm(screen.getByLabelText(m['auth.login.password_label']()));

    expect(await screen.findByText(m['passkey.s21']())).toBeInTheDocument();
    expect(localStorage.getItem('accessToken')).toBe(mkToken(OWNER, 'access'));
    expect(server.sent('PATCH', `${LIST}/${ID_1}`)).toHaveLength(1);
  });

  it.each([
    ['gone', [], m['passkey.s31']()],
    ['renamed elsewhere', [passkey(ID_1, 'Other name')], m['passkey.s15.help']()],
  ])('does not repeat when the key is %s after signing in', async (_label, after, text) => {
    recentFirst();
    routes[`POST ${LOGIN}`] = () => {
      keys = after;
      return json(tokenPair(OWNER, 6));
    };
    await loaded();
    await askedToSignIn();
    type(m['auth.login.password_label'](), 'pw');
    await submitForm(screen.getByLabelText(m['auth.login.password_label']()));

    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(server.sent('PATCH', `${LIST}/${ID_1}`)).toHaveLength(1);
  });

  it('hides the list and closes the dialog when another tab signs someone else in', async () => {
    await loaded();
    await openRename();
    await act(async () => {
      localStorage.setItem('accessToken', mkToken('user-b'));
      window.dispatchEvent(new StorageEvent('storage', { key: 'accessToken' }));
    });

    expect(screen.queryByRole('dialog')).toBeNull();
    expect(screen.queryByText('Laptop')).toBeNull();
  });

  it('reports a key removed elsewhere and reads the list again', async () => {
    routes[`DELETE ${LIST}/${ID_1}`] = () => {
      keys = [];
      return json(errorBody('PASSKEY_NOT_FOUND'), 404);
    };
    await loaded();
    await openRemove();
    await confirmRemove();

    expect(await screen.findByText(m['passkey.s31']())).toBeInTheDocument();
    await waitFor(() => expect(server.sent('GET', LIST)).toHaveLength(2));
  });

  it.each([
    ['PASSKEY_RATE_LIMITED', 429, { retryAfterSeconds: 42 }, m['passkey.s27']({ seconds: '42' })],
    ['PASSKEY_NOT_ELIGIBLE', 409, undefined, m['passkey.s26']()],
    ['PASSKEY_REGISTRATION_ACTIVE', 409, undefined, m['passkey.s30']()],
  ])('words %s', async (code, statusCode, details, text) => {
    routes[`DELETE ${LIST}/${ID_1}`] = () => json(errorBody(code, details), statusCode);
    await loaded();
    await openRemove();
    await confirmRemove();

    expect(await screen.findByText(text)).toBeInTheDocument();
    if (statusCode === 429) {
      expect(button(m['passkey.s18.remove']())).toBeDisabled();
      expect(screen.getByRole('alert').parentElement).toHaveFocus();
    } else expect(button(m['passkey.s18.remove']())).toHaveFocus();
  });

  it('puts the focus back on the name when the server refuses a rename', async () => {
    routes[`PATCH ${LIST}/${ID_1}`] = () => json(errorBody('PASSKEY_NOT_ELIGIBLE'), 409);
    await loaded();
    await openRename();
    await confirmRename();

    expect(await screen.findByText(m['passkey.s26']())).toBeInTheDocument();
    expect(screen.getByLabelText(m['passkey.s15.label']())).toHaveFocus();
  });

  it.each(['DELETE', 'finish'])('keeps the unknown result of %s on screen and reads nothing by itself', async (which) => {
    const unreachable = () => Promise.reject(new TypeError('offline'));
    routes[`DELETE ${LIST}/${ID_1}`] = unreachable;
    routes[`POST ${FINISH}`] = unreachable;
    routes[`GET ${LIST}`] = () => (server.sent('GET', LIST).length > 1 ? json(errorBody('AUTHENTICATION_REQUIRED'), 401) : json(statusBody(keys)));
    routes['POST /api/auth/refresh'] = () => json(errorBody('AUTHENTICATION_REQUIRED'), 401);
    const expired = vi.fn();
    window.addEventListener('auth:session-expired', expired);
    await loaded();
    if (which === 'DELETE') {
      await openRemove();
      await confirmRemove();
    } else {
      await toName();
      await save();
    }

    expect(await screen.findByText(which === 'DELETE' ? m['passkey.s36']() : m['passkey.s29']())).toBeInTheDocument();
    expect(button(m['passkey.s33.reload']())).toBeInTheDocument();
    expect(server.sent('GET', LIST)).toHaveLength(1);
    expect(expired).not.toHaveBeenCalled();
    expect(window.location.search).toContain('tab=security');
    window.removeEventListener('auth:session-expired', expired);
  });

  it('reads the list again after an unknown rename', async () => {
    routes[`PATCH ${LIST}/${ID_1}`] = () => json(errorBody('INTERNAL_ERROR'), 500);
    await loaded();
    await openRename();
    await confirmRename();

    expect(await screen.findByText(m['passkey.s36']())).toBeInTheDocument();
    await waitFor(() => expect(server.sent('GET', LIST)).toHaveLength(2));
  });

  it.each(['finish', 'PATCH', 'DELETE'])('unlocks when the body of %s never arrives', async (which) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const stalled = () => new Response(new ReadableStream(), { status: 200, headers: { 'content-type': 'application/json' } });
    routes[`POST ${FINISH}`] = stalled;
    routes[`PATCH ${LIST}/${ID_1}`] = stalled;
    routes[`DELETE ${LIST}/${ID_1}`] = stalled;
    await loaded();
    if (which === 'finish') {
      await toName();
      await save();
    } else if (which === 'PATCH') {
      await openRename();
      await confirmRename();
    } else {
      await openRemove();
      await confirmRemove();
    }
    expect(screen.queryByRole('button', { name: 'Close' })).toBeNull();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(21_000);
    });

    expect(screen.getByRole('button', { name: 'Close' })).toBeInTheDocument();
  });
});
