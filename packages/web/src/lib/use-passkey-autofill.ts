'use client';

/**
 * The quiet passkey sign-in waiting behind an email field: the browser lists the
 * saved passkeys among its autofill suggestions. Nothing about it is shown until
 * the user has picked one.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { loginWithPasskey } from './auth-login';
import { DEFAULT_RETRY_AFTER_SECONDS, type PasskeyFailure, supportsPasskeyAutofill } from './passkey-browser';
import { type PasskeyAttemptHandle, usePasskeyAttempt } from './use-passkey-attempt';
import { usePasskeyCapability } from './use-passkeys';

export interface UsePasskeyAutofillOptions {
  /** True while the email field is on screen; closing ends the wait. */
  open: boolean;
  /** False while another way of signing in is under way. */
  enabled: boolean;
  /** When given, only this user may sign in (`null`: unknown, so nobody can). */
  expectedUserId?: string | null;
  /** The user picked a passkey; exactly one of the callbacks below follows unless the caller stops it. */
  onSelected: () => void;
  onAuthenticated: (username: string) => void;
  onAccountMismatch?: () => void;
  onFailed: (failure: PasskeyFailure) => void;
}

export function usePasskeyAutofill(options: UsePasskeyAutofillOptions) {
  const { open, enabled } = options;
  const passkeyAttempt = usePasskeyAttempt();
  const { usable } = usePasskeyCapability();
  const [supported, setSupported] = useState(false);

  const running = useRef<PasskeyAttemptHandle | null>(null);
  /** This opening has had its automatic start, or another method has taken over. */
  const started = useRef(false);
  const retryAt = useRef(0);
  const latest = useRef({ ...options, usable, supported });
  // Ahead of the passive effects, so a focus moved by one of them sees this render.
  useLayoutEffect(() => {
    latest.current = { ...options, usable, supported };
  });

  useEffect(() => {
    if (!usable) return;
    let stale = false;
    void supportsPasskeyAutofill().then((answer) => {
      if (!stale) setSupported(answer);
    });
    return () => {
      stale = true;
    };
  }, [usable]);

  const canStart = useCallback(() => {
    const now = latest.current;
    return now.open && now.enabled && now.usable && now.supported && Date.now() >= retryAt.current;
  }, []);

  const start = useCallback(() => {
    started.current = true;
    const attempt = passkeyAttempt.begin();
    running.current = attempt;
    let selected = false;
    const ceremony = {
      mode: 'autofill' as const,
      onAssertion: () => {
        if (running.current !== attempt) return;
        selected = true;
        latest.current.onSelected();
      },
    };
    const { expectedUserId } = latest.current;
    const signIn = expectedUserId === undefined ? loginWithPasskey(attempt, undefined, ceremony) : loginWithPasskey(attempt, expectedUserId, ceremony);
    void signIn.then((result) => {
      // The session is already stored: it is reported even if the wait has since been written off.
      if (result.kind === 'authenticated') {
        if (running.current === attempt) running.current = null;
        latest.current.onAuthenticated(result.username);
        return;
      }
      if (running.current !== attempt) return;
      running.current = null;
      const failure = 'failure' in result ? result.failure : undefined;
      if (failure?.kind === 'rate_limited') retryAt.current = Date.now() + (failure.retryAfterSeconds ?? DEFAULT_RETRY_AFTER_SECONDS) * 1000;
      if (!selected) return;
      if (result.kind === 'account_mismatch') latest.current.onAccountMismatch?.();
      else latest.current.onFailed(failure ?? { kind: 'api' });
    });
  }, [passkeyAttempt]);

  useEffect(() => {
    if (!open) return;
    return () => {
      running.current?.cancel();
      running.current = null;
      started.current = false;
    };
  }, [open]);

  const ready = open && enabled && usable && supported;
  useEffect(() => {
    if (!ready) return;
    let stale = false;
    // Deferred so that an effect run twice on mount asks the server only once.
    queueMicrotask(() => {
      if (!stale && !started.current && canStart()) start();
    });
    return () => {
      stale = true;
    };
  }, [ready, canStart, start]);

  /** The user touched the email field: wait again if nothing is waiting. */
  const interact = useCallback(() => {
    if (!canStart()) return;
    if (running.current) {
      // After sleep the deadline can have passed before its timer has run.
      if (!running.current.isExpired()) return;
      running.current.cancel();
      running.current = null;
    }
    start();
  }, [canStart, start]);

  const release = useCallback(() => {
    started.current = true;
    running.current = null;
  }, []);

  /** For the passkey button: its attempt replaces the waiting one. */
  const begin = useCallback(() => {
    release();
    return passkeyAttempt.begin();
  }, [release, passkeyAttempt]);

  /** For every other way of signing in, and for leaving. */
  const stop = useCallback(() => {
    release();
    passkeyAttempt.cancel();
  }, [release, passkeyAttempt]);

  return useMemo(() => ({ interact, begin, stop }), [interact, begin, stop]);
}
