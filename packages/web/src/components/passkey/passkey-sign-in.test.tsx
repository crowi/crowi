import * as m from '@paraglide/messages.js';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertionResponse, capabilityHere, errorBody, fakeApi, json, stubPasskeySupport, tokenPair } from '@/lib/test-utils/passkeys';
import { usePasskeyAttempt } from '@/lib/use-passkey-attempt';

const webauthn = vi.hoisted(() => ({ startAuthentication: vi.fn(), startRegistration: vi.fn(), cancelCeremony: vi.fn(), loaded: vi.fn() }));
vi.mock('@simplewebauthn/browser', () => {
  webauthn.loaded();
  return {
    startAuthentication: webauthn.startAuthentication,
    startRegistration: webauthn.startRegistration,
    WebAuthnAbortService: { cancelCeremony: webauthn.cancelCeremony },
  };
});

import { PasskeySignIn } from './passkey-sign-in';

const CAPABILITY = 'GET /api/auth/passkeys/capability';
const OPTIONS = 'POST /api/auth/passkeys/options';
const VERIFY = 'POST /api/auth/passkeys/verify';
const TOKEN = 'A'.repeat(43);

let routes: Parameters<typeof fakeApi>[0];
let server: ReturnType<typeof fakeApi>;
const onAuthenticated = vi.fn();
const onSettled = vi.fn();

function Harness() {
  const attempts = usePasskeyAttempt();
  return <PasskeySignIn begin={attempts.begin} onAuthenticated={onAuthenticated} onSettled={onSettled} />;
}

const renderButton = () => {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>,
  );
};

const signInButton = () => screen.findByRole('button', { name: m['passkey.s19']() });
const clickSignIn = async () => {
  const button = await signInButton();
  await act(async () => {
    fireEvent.click(button);
  });
};

beforeEach(() => {
  stubPasskeySupport();
  localStorage.clear();
  onAuthenticated.mockReset();
  onSettled.mockReset();
  webauthn.startAuthentication.mockReset().mockResolvedValue(assertionResponse);
  webauthn.cancelCeremony.mockReset();
  routes = {
    [CAPABILITY]: () => json(capabilityHere()),
    [OPTIONS]: () => json({ challengeToken: TOKEN, expiresIn: 300, options: { challenge: 'c' } }),
    [VERIFY]: () => json(tokenPair('user-a')),
  };
  server = fakeApi(routes);
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const options = () => server.sent('POST', '/api/auth/passkeys/options');
const verify = () => server.sent('POST', '/api/auth/passkeys/verify');

describe('PasskeySignIn', () => {
  it('asks for nothing until the button is pressed, and loads the library only then', async () => {
    renderButton();
    await signInButton();
    expect(options()).toHaveLength(0);
    expect(webauthn.loaded).not.toHaveBeenCalled();

    await clickSignIn();
    await waitFor(() => expect(onAuthenticated).toHaveBeenCalledWith('alice'));
    expect(verify()[0].body).toEqual({ challengeToken: TOKEN, response: assertionResponse });
    expect(verify()[0].headers.has('authorization')).toBe(false);
    expect(options()[0].credentials).toBe('include');
    expect(localStorage.getItem('accessToken')).toBe(tokenPair('user-a').accessToken);
  });

  it('offers no button before the capability is read, during SSR, or without WebAuthn', async () => {
    expect(
      renderToString(
        <QueryClientProvider client={new QueryClient()}>
          <Harness />
        </QueryClientProvider>,
      ),
    ).toBe('');
    stubPasskeySupport(false);
    renderButton();
    await waitFor(() => expect(server.sent('GET', '/api/auth/passkeys/capability')).toHaveLength(1));
    expect(screen.queryByRole('button')).toBeNull();
  });

  it.each([
    ['another origin', () => json({ ...capabilityHere(), origin: 'https://elsewhere.example' })],
    ['an unavailable wiki', () => json({ available: false, reason: 'INSECURE_ORIGIN' })],
    ['a failed read', () => json(errorBody('PASSKEY_UNAVAILABLE'), 503)],
  ])('offers no button for %s', async (_label, handler) => {
    routes[CAPABILITY] = handler;
    renderButton();
    await waitFor(() => expect(server.sent('GET', '/api/auth/passkeys/capability')).toHaveLength(1));
    await act(async () => {});

    expect(screen.queryByRole('button')).toBeNull();
    expect(options()).toHaveLength(0);
  });

  it('offers the button when the browser reports no platform authenticator (a security key still works)', async () => {
    renderButton();
    expect(await signInButton()).toBeEnabled();
  });

  it.each([
    [401, 'PASSKEY_INVALID'],
    [401, 'USER_SUSPENDED'],
  ])('says the same thing for any refusal (%i %s)', async (status, code) => {
    routes[VERIFY] = () => json(errorBody(code), status);
    renderButton();
    await clickSignIn();

    expect(await screen.findByText(m['passkey.s25']())).toBeInTheDocument();
    expect(screen.queryByText('server text')).toBeNull();
    expect(onSettled).toHaveBeenCalledTimes(1);
    expect(verify()).toHaveLength(1);
  });

  it('holds the button back for the time the server asks', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    routes[OPTIONS] = () => json(errorBody('PASSKEY_RATE_LIMITED', { retryAfterSeconds: 30 }), 429);
    renderButton();
    await clickSignIn();

    expect(await screen.findByText(m['passkey.s27']({ seconds: '30' }))).toBeInTheDocument();
    expect(await signInButton()).toBeDisabled();
    expect(screen.getByRole('alert').parentElement).toHaveFocus();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(31_000);
    });
    expect(await signInButton()).toBeEnabled();
    expect(options()).toHaveLength(1);
  });

  it.each([
    ['unavailable', OPTIONS, () => json(errorBody('PASSKEY_UNAVAILABLE'), 503), m['passkey.s49']()],
    ['a rejected origin', OPTIONS, () => json(errorBody('AUTH_REQUEST_REJECTED'), 403), m['passkey.s10']()],
    ['an unreachable wiki', OPTIONS, () => Promise.reject(new TypeError('offline')), m['passkey.s28']()],
    ['a server failure', VERIFY, () => json(errorBody('INTERNAL_ERROR'), 500), m['passkey.s28']()],
  ])('reports %s', async (_label, route, handler, text) => {
    routes[route] = handler;
    renderButton();
    await clickSignIn();

    expect(await screen.findByText(text)).toBeInTheDocument();
  });

  it.each([
    ['AbortError', m['passkey.s22']()],
    ['NotAllowedError', m['passkey.s37']()],
  ])('treats a browser %s as a status, not an error', async (name, text) => {
    webauthn.startAuthentication.mockRejectedValue(Object.assign(new Error('authenticator text'), { name }));
    renderButton();
    await clickSignIn();

    expect(await screen.findByText(text)).toBeInTheDocument();
    expect(screen.queryByRole('alert')).toBeNull();
    expect(verify()).toHaveLength(0);
  });

  it('sends nothing for an assertion that names no account', async () => {
    webauthn.startAuthentication.mockResolvedValue({ ...assertionResponse, response: { ...assertionResponse.response, userHandle: undefined } });
    renderButton();
    await clickSignIn();

    expect(await screen.findByText(m['passkey.s25']())).toBeInTheDocument();
    expect(verify()).toHaveLength(0);
  });

  it('expires at the deadline the options set, and does not verify afterwards', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let resolve!: (value: unknown) => void;
    webauthn.startAuthentication.mockImplementation(() => new Promise((r) => (resolve = r)));
    routes[OPTIONS] = () => json({ challengeToken: TOKEN, expiresIn: 60, options: { challenge: 'c' } });
    renderButton();
    await clickSignIn();
    await screen.findByText(m['passkey.s14.prompt']());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(61_000);
      resolve(assertionResponse);
    });

    expect(await screen.findByText(m['passkey.s23']())).toBeInTheDocument();
    expect(webauthn.cancelCeremony).toHaveBeenCalled();
    expect(verify()).toHaveLength(0);
  });

  it('does not start a second operation on a double press, and cancels on the cancel button', async () => {
    webauthn.startAuthentication.mockImplementation(() => new Promise(() => {}));
    renderButton();
    const button = await signInButton();
    await act(async () => {
      fireEvent.click(button);
      fireEvent.click(button);
    });
    await screen.findByText(m['passkey.s14.prompt']());
    expect(options()).toHaveLength(1);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: m['passkey.s35.cancel']() }));
    });

    expect(screen.getByText(m['passkey.s22']())).toBeInTheDocument();
    expect(webauthn.cancelCeremony).toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledWith({ kind: 'cancelled' });
    expect(await signInButton()).toBeEnabled();
  });

  it('stores nothing that arrives after it is unmounted', async () => {
    let answer!: (response: Response) => void;
    routes[VERIFY] = () => new Promise<Response>((r) => (answer = r));
    const view = renderButton();
    await clickSignIn();
    await waitFor(() => expect(verify()).toHaveLength(1));
    view.unmount();
    await act(async () => {
      answer(json(tokenPair('user-a')));
    });

    expect(localStorage.getItem('accessToken')).toBeNull();
    expect(onAuthenticated).not.toHaveBeenCalled();
  });
});
