'use client';

import * as m from '@paraglide/messages.js';
import { KeySquare, Loader2 } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { FormErrorList } from '@/components/ui/form-error-list';
import { loginWithPasskey, type PasskeyLoginResult } from '@/lib/auth-login';
import { type PasskeyNotice, signInNotice } from '@/lib/passkey-messages';
import type { PasskeyAttemptHandle } from '@/lib/use-passkey-attempt';
import { usePasskeyCapability } from '@/lib/use-passkeys';
import { useRateLimitHold } from '@/lib/use-rate-limit-hold';

export interface PasskeySignInProps {
  begin: () => PasskeyAttemptHandle;
  /** When given, only this user may sign in (`null`: unknown, so nobody can). */
  expectedUserId?: string | null;
  onAuthenticated: (username: string) => void;
  onAccountMismatch?: () => void;
  /** The current attempt failed or was stopped by the user. Not called when the caller itself ended it. */
  onSettled?: (result: PasskeyLoginResult) => void;
  disabled?: boolean;
}

type Phase = 'idle' | 'busy' | 'prompt';

/** The "sign in with a passkey" button. It draws nothing where passkeys cannot be used. */
export function PasskeySignIn({ begin, expectedUserId, onAuthenticated, onAccountMismatch, onSettled, disabled }: PasskeySignInProps) {
  const { usable } = usePasskeyCapability();
  const [phase, setPhase] = useState<Phase>('idle');
  const [notice, setNotice] = useState<PasskeyNotice | null>(null);
  const [rateLimited, holdIfRateLimited] = useRateLimitHold();
  // Also the guard against a second press before the first has been drawn.
  const attemptRef = useRef<PasskeyAttemptHandle | null>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  const refocusRef = useRef(false);
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      // Too late to matter once the tokens are stored; before that, nothing may be stored after leaving.
      attemptRef.current?.cancel();
    };
  }, []);

  useEffect(() => {
    if (phase !== 'idle' || !refocusRef.current) return;
    refocusRef.current = false;
    // A button held back by the rate limit cannot take the focus, so the reason does.
    if (buttonRef.current?.disabled) noticeRef.current?.focus();
    else buttonRef.current?.focus();
  }, [phase]);

  if (!usable) return null;

  const settle = (result: PasskeyLoginResult) => {
    refocusRef.current = true;
    setPhase('idle');
    onSettled?.(result);
  };

  const showFailure = (result: PasskeyLoginResult) => {
    const failure = 'failure' in result ? result.failure : undefined;
    if (!failure) {
      setNotice(result.kind === 'error' ? { tone: 'error', text: result.message } : null);
      return;
    }
    setNotice(signInNotice(failure));
    holdIfRateLimited(failure);
  };

  const signIn = async () => {
    if (phase !== 'idle' || attemptRef.current?.isActive()) return;
    setNotice(null);
    setPhase('busy');
    const attempt = begin();
    attemptRef.current = attempt;
    const observed: PasskeyAttemptHandle = {
      ...attempt,
      // The options have arrived once the deadline is known; the browser's prompt comes next.
      setDeadline: (expiresIn, requestedAt) => {
        attempt.setDeadline(expiresIn, requestedAt);
        if (mountedRef.current && attemptRef.current === attempt) setPhase('prompt');
      },
    };
    const result = expectedUserId === undefined ? await loginWithPasskey(observed) : await loginWithPasskey(observed, expectedUserId);
    // The sign-in is already stored: it is reported even to a form that has since gone.
    if (result.kind === 'authenticated') {
      if (attemptRef.current === attempt) attemptRef.current = null;
      onAuthenticated(result.username);
      // A caller that stays on screen (the account moved under it) needs the button back.
      if (mountedRef.current) setPhase('idle');
      return;
    }
    if (!mountedRef.current || attemptRef.current !== attempt) return;
    attemptRef.current = null;
    if (result.kind === 'interrupted') {
      setPhase('idle');
      return;
    }
    if (result.kind === 'account_mismatch') {
      onAccountMismatch?.();
      refocusRef.current = true;
      setPhase('idle');
      return;
    }
    showFailure(result);
    settle(result);
  };

  const cancel = () => {
    const attempt = attemptRef.current;
    attemptRef.current = null;
    attempt?.cancel();
    setNotice({ tone: 'status', text: m['passkey.s22']() });
    settle({ kind: 'cancelled' });
  };

  const pending = phase !== 'idle';

  return (
    <div className="space-y-2">
      {notice?.tone === 'error' && (
        <div ref={noticeRef} tabIndex={-1}>
          <FormErrorList errors={[notice.text]} />
        </div>
      )}
      <Button
        ref={buttonRef}
        type="button"
        variant="outline"
        size="lg"
        className="h-auto min-h-10 w-full whitespace-normal py-2"
        disabled={disabled || pending || rateLimited}
        onClick={() => void signIn()}
      >
        {pending ? <Loader2 className="h-4 w-4 shrink-0 animate-spin" /> : <KeySquare className="h-4 w-4 shrink-0" />}
        {m['passkey.s19']()}
      </Button>
      <div role="status" aria-live="polite" className="text-muted-foreground text-center text-sm empty:hidden">
        {pending ? (phase === 'prompt' ? m['passkey.s14.prompt']() : m['passkey.s35.busy']()) : notice?.tone === 'status' ? notice.text : null}
      </div>
      {pending && (
        <Button type="button" variant="ghost" size="sm" className="w-full" onClick={cancel}>
          {m['passkey.s35.cancel']()}
        </Button>
      )}
    </div>
  );
}
