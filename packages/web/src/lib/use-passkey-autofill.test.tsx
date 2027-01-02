import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { StrictMode, useLayoutEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { assertionResponse, capabilityHere, errorBody, fakeApi, json, stubPasskeySupport, tokenPair } from './test-utils/passkeys';
import { usePasskeyAutofill, type UsePasskeyAutofillOptions } from './use-passkey-autofill';

const webauthn = vi.hoisted(() => ({ startAuthentication: vi.fn(), cancelCeremony: vi.fn() }));
vi.mock('@simplewebauthn/browser', () => ({
  startAuthentication: webauthn.startAuthentication,
  WebAuthnAbortService: { cancelCeremony: webauthn.cancelCeremony },
}));

const OPTIONS = 'POST /api/auth/passkeys/options';
const VERIFY = 'POST /api/auth/passkeys/verify';
const optionsBody = () => json({ challengeToken: 'A'.repeat(43), expiresIn: 300, options: { challenge: 'c' } });

type Autofill = ReturnType<typeof usePasskeyAutofill>;
let autofill: Autofill;
const callbacks = { onSelected: vi.fn(), onAuthenticated: vi.fn(), onAccountMismatch: vi.fn(), onFailed: vi.fn() };

function Form(props: Partial<UsePasskeyAutofillOptions>) {
  const value = usePasskeyAutofill({ open: true, enabled: true, ...callbacks, ...props });
  useLayoutEffect(() => {
    autofill = value;
  });
  const [text, setText] = useState('');
  return (
    <input
      aria-label="email"
      autoComplete="username webauthn"
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        value.interact();
      }}
      onFocus={value.interact}
    />
  );
}

let routes: Parameters<typeof fakeApi>[0];
let server: ReturnType<typeof fakeApi>;
let availability: ReturnType<typeof vi.fn>;
let ceremony: { resolve: (value: unknown) => void; reject: (error: unknown) => void };

const sentOptions = () => server.sent('POST', '/api/auth/passkeys/options');
const sentVerify = () => server.sent('POST', '/api/auth/passkeys/verify');

/** Lets the capability read, the support check, the lazy library import and the fake fetch run. */
const settle = async () => {
  for (let i = 0; i < 5; i++) await act(() => vi.advanceTimersByTimeAsync(1));
};

const mount = async (props: Partial<UsePasskeyAutofillOptions> = {}, strict = false) => {
  const client = new QueryClient();
  const tree = (next: Partial<UsePasskeyAutofillOptions>) => {
    const form = (
      <QueryClientProvider client={client}>
        <Form {...next} />
      </QueryClientProvider>
    );
    return strict ? <StrictMode>{form}</StrictMode> : form;
  };
  const view = render(tree(props));
  await settle();
  return {
    unmount: view.unmount,
    update: async (next: Partial<UsePasskeyAutofillOptions>) => {
      view.rerender(tree(next));
      await settle();
    },
  };
};

const interact = async () => {
  act(() => autofill.interact());
  await settle();
};

const pick = async () => {
  await act(async () => ceremony.resolve(assertionResponse));
  await settle();
};

beforeEach(() => {
  vi.useFakeTimers();
  localStorage.clear();
  Object.values(callbacks).forEach((fn) => fn.mockReset());
  stubPasskeySupport();
  availability = vi.fn().mockResolvedValue(true);
  (window.PublicKeyCredential as unknown as Record<string, unknown>).isConditionalMediationAvailable = availability;
  webauthn.cancelCeremony.mockReset();
  webauthn.startAuthentication.mockReset().mockImplementation(() => new Promise((resolve, reject) => (ceremony = { resolve, reject })));
  routes = {
    'GET /api/auth/passkeys/capability': () => json(capabilityHere()),
    [OPTIONS]: optionsBody,
    [VERIFY]: () => json(tokenPair('user-a', 8)),
  };
  server = fakeApi(routes);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
});

describe('starting to wait', () => {
  it('asks once per opening in a supporting browser, across StrictMode, rerenders and reopening', async () => {
    const view = await mount({}, true);
    expect(sentOptions()).toHaveLength(1);
    expect(webauthn.startAuthentication).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ useBrowserAutofill: true }));

    await view.update({});
    fireEvent.focus(screen.getByLabelText('email'));
    await settle();
    expect(sentOptions()).toHaveLength(1);

    await view.update({ open: false });
    await view.update({ open: true });
    expect(sentOptions()).toHaveLength(2);
  });

  it.each([
    ['answers false', () => availability.mockResolvedValue(false)],
    ['has no such function', () => delete (window.PublicKeyCredential as unknown as Record<string, unknown>).isConditionalMediationAvailable],
    ['throws', () => availability.mockRejectedValue(new Error('no'))],
    ['cannot use passkeys here', () => (routes['GET /api/auth/passkeys/capability'] = () => json({ available: false, reason: 'INSECURE_ORIGIN' }))],
  ])('does nothing when the browser or wiki %s', async (_label, arrange) => {
    arrange();
    await mount();
    await interact();

    expect(sentOptions()).toHaveLength(0);
  });

  it('does not start by itself once another method has stopped it', async () => {
    const view = await mount({ enabled: false });
    act(() => autofill.stop());
    await view.update({ enabled: true });
    expect(sentOptions()).toHaveLength(0);

    await interact();
    expect(sentOptions()).toHaveLength(1);
  });
});

describe('before a passkey is picked', () => {
  const expectSilent = () => {
    for (const fn of Object.values(callbacks)) expect(fn).not.toHaveBeenCalled();
  };

  it.each([
    ['the options request fails', () => (routes[OPTIONS] = () => json(errorBody('INTERNAL'), 500)), async () => {}],
    ['the browser refuses', () => {}, async () => ceremony.reject(new DOMException('no', 'NotAllowedError'))],
    ['the time runs out', () => {}, async () => void (await vi.advanceTimersByTimeAsync(300_000))],
  ])('says nothing when %s, and waits again only when the field is used', async (_label, arrange, end) => {
    arrange();
    await mount();
    await act(end);
    await settle();
    await act(() => vi.advanceTimersByTimeAsync(600_000));
    expectSilent();
    expect(sentOptions()).toHaveLength(1);

    await interact();
    expect(sentOptions()).toHaveLength(2);
    expectSilent();
  });

  it('ignores use of the field while waiting, but not once the clock has passed the deadline', async () => {
    await mount();
    await interact();
    await interact();
    expect(sentOptions()).toHaveLength(1);

    vi.setSystemTime(Date.now() + 300_001);
    await interact();
    expect(sentOptions()).toHaveLength(2);
    expectSilent();
  });

  it('holds off until the rate limit has passed', async () => {
    routes[OPTIONS] = () => json(errorBody('TOO_MANY', { retryAfterSeconds: 60 }), 429);
    await mount();
    routes[OPTIONS] = optionsBody;
    await interact();
    expect(sentOptions()).toHaveLength(1);

    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(sentOptions()).toHaveLength(1);
    await interact();
    expect(sentOptions()).toHaveLength(2);
    expectSilent();
  });
});

describe('ending the wait', () => {
  type View = Awaited<ReturnType<typeof mount>>;
  const ways: [string, (view: View) => Promise<void> | void][] = [
    ['stop()', () => act(() => autofill.stop())],
    ['begin()', () => act(() => void autofill.begin())],
    ['closing', (view) => view.update({ open: false })],
    ['unmounting', (view) => view.unmount()],
  ];

  describe.each(ways)('by %s', (_label, end) => {
    it.each(['options', 'assertion', 'verify'] as const)('stores and reports nothing while waiting for the %s', async (stage) => {
      let answer!: () => void;
      const held = (body: () => Response) => () => new Promise<Response>((resolve) => (answer = () => resolve(body())));
      if (stage === 'options') routes[OPTIONS] = held(optionsBody);
      if (stage === 'verify') routes[VERIFY] = held(() => json(tokenPair('user-a', 8)));
      const view = await mount();
      if (stage === 'verify') await pick();

      await end(view);
      await act(async () => {
        if (stage === 'assertion') ceremony.resolve(assertionResponse);
        else answer();
      });
      await settle();

      expect(localStorage.getItem('accessToken')).toBeNull();
      expect(callbacks.onAuthenticated).not.toHaveBeenCalled();
      expect(callbacks.onFailed).not.toHaveBeenCalled();
      if (stage !== 'verify') expect(sentVerify()).toHaveLength(0);
    });
  });

  it('leaves the button attempt alone when the field closes', async () => {
    const view = await mount();
    let button!: ReturnType<Autofill['begin']>;
    act(() => {
      button = autofill.begin();
    });
    await view.update({ open: false });

    expect(button.signal.aborted).toBe(false);
  });

  it('cancels a prompt the library only creates after the attempt has ended', async () => {
    await mount();
    const { overrideGetOptions } = webauthn.startAuthentication.mock.calls[0]![0];
    const getOptions = {};

    expect(overrideGetOptions(getOptions)).toBe(getOptions);
    expect(webauthn.cancelCeremony).not.toHaveBeenCalled();
    act(() => autofill.stop());
    webauthn.cancelCeremony.mockClear();
    overrideGetOptions(getOptions);
    expect(webauthn.cancelCeremony).toHaveBeenCalledTimes(1);
  });
});

describe('after a passkey is picked', () => {
  it('stores the session and reports it', async () => {
    await mount();
    await pick();

    expect(callbacks.onSelected).toHaveBeenCalledTimes(1);
    expect(callbacks.onAuthenticated).toHaveBeenCalledExactlyOnceWith('alice');
    expect(localStorage.getItem('accessToken')).not.toBeNull();
  });

  it('reports another account apart from other failures', async () => {
    await mount({ expectedUserId: 'user-b' });
    await pick();

    expect(callbacks.onAccountMismatch).toHaveBeenCalledTimes(1);
    expect(callbacks.onFailed).not.toHaveBeenCalled();
    expect(localStorage.getItem('accessToken')).toBeNull();
  });

  it.each([
    ['api', () => json(errorBody('PASSKEY_X'), 401), 'api', 0],
    ['refused', () => json(errorBody('PASSKEY_INVALID'), 401), 'refused', 0],
    ['network', () => Promise.reject(new TypeError('offline')), 'network', 0],
    ['rate limit', () => json(errorBody('TOO_MANY'), 429), 'rate_limited', 300_000],
  ])('reports a %s failure once and can be tried again', async (_label, handler, kind, wait) => {
    routes[VERIFY] = handler;
    await mount();
    await pick();

    expect(callbacks.onFailed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind }));
    await act(() => vi.advanceTimersByTimeAsync(wait));
    await interact();
    expect(sentOptions()).toHaveLength(2);
  });

  it.each([
    ['its timer has run', async () => void (await vi.advanceTimersByTimeAsync(300_000))],
    ['only the clock has passed', async () => void vi.setSystemTime(Date.now() + 300_001)],
  ])('reports an expiry without verifying when %s', async (_label, pass) => {
    await mount();
    await act(pass);
    await pick();

    expect(callbacks.onSelected).toHaveBeenCalledTimes(1);
    expect(callbacks.onFailed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: 'expired' }));
    expect(sentVerify()).toHaveLength(0);
    await interact();
    expect(sentOptions()).toHaveLength(2);
  });
});
