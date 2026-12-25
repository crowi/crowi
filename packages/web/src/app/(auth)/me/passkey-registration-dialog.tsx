'use client';

import {
  type PasskeyAuthenticationOptions,
  PasskeyNameSchema,
  type PasskeyRegistrationAuthorizeRequest,
  type PasskeyRegistrationResponse,
  type TwoFactorMethod,
} from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { FormErrorList } from '@/components/ui/form-error-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { getAccessToken } from '@/lib/auth-token';
import { readUserId } from '@/lib/editor-reauth-account';
import { authenticatePasskey, createPasskey, type PasskeyAttempt, type PasskeyFailure, passkeyError } from '@/lib/passkey-browser';
import { type PasskeyNotice, settingsNotice } from '@/lib/passkey-messages';
import { type PasskeyAttemptHandle, usePasskeyAttempt } from '@/lib/use-passkey-attempt';
import { keepSecurityTab, passkeyKeys, usePasskeyActions } from '@/lib/use-passkeys';
import { useRateLimitHold } from '@/lib/use-rate-limit-hold';
import { TwoFactorDialogShell } from './two-factor-dialog-shell';
import { PasswordFactorFields } from './two-factor-factor-dialog';

interface Props {
  open: boolean;
  ownerId: string;
  onOpenChange: (open: boolean) => void;
  onRestoreFocus: () => void;
  /** The browser made a passkey that was never sent to the wiki. */
  onUnfinished: () => void;
}

export function PasskeyRegistrationDialog({ open, ownerId, onOpenChange, onRestoreFocus, onUnfinished }: Props) {
  return (
    <TwoFactorDialogShell open={open} onOpenChange={onOpenChange} onRestoreFocus={onRestoreFocus}>
      {(setLocked) => <RegistrationFlow open={open} ownerId={ownerId} setLocked={setLocked} onClose={() => onOpenChange(false)} onUnfinished={onUnfinished} />}
    </TwoFactorDialogShell>
  );
}

type Step = 'starting' | 'proof' | 'proving' | 'prompt' | 'naming' | 'saving' | 'done' | 'failed' | 'unknown';

interface Intent {
  token: string;
  proofOptions: PasskeyAuthenticationOptions | null;
  totpEnabled: boolean;
}

const RESTART_WITH_NEW_PROOF = ['CURRENT_PASSWORD_INVALID', 'TWO_FACTOR_CODE_INVALID', 'TWO_FACTOR_CONFIRMATION_REQUIRED'];

export function RegistrationFlow({
  open,
  ownerId,
  setLocked,
  onClose,
  onUnfinished,
}: {
  open: boolean;
  ownerId: string;
  setLocked: (locked: boolean) => void;
  onClose: () => void;
  onUnfinished: () => void;
}) {
  const id = useId();
  const attempts = usePasskeyAttempt();
  const actions = usePasskeyActions(ownerId);
  const queryClient = useQueryClient();

  const [step, setStep] = useState<Step>('starting');
  const [notice, setNotice] = useState<PasskeyNotice | null>(null);
  const [intent, setIntent] = useState<Intent | null>(null);
  const [password, setPassword] = useState('');
  const [method, setMethod] = useState<TwoFactorMethod>('totp');
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [nameError, setNameError] = useState<string | null>(null);
  const [showUnfinished, setShowUnfinished] = useState(false);
  const [canReload, setCanReload] = useState(false);
  const [rateLimited, holdIfRateLimited] = useRateLimitHold();

  const attemptRef = useRef<PasskeyAttemptHandle | null>(null);
  const intentRef = useRef<string | null>(null);
  const authorizationRef = useRef<string | null>(null);
  const responseRef = useRef<PasskeyRegistrationResponse | null>(null);
  const createdRef = useRef(false);
  const finishSentRef = useRef(false);
  const mountedRef = useRef(false);
  const nameRef = useRef<HTMLInputElement>(null);

  const clearSecrets = () => {
    setPassword('');
    setCode('');
    setIntent(null);
    setName('');
    authorizationRef.current = null;
    responseRef.current = null;
  };

  /** Lets the server drop an intent this dialog will not finish. Best effort, once. */
  const releaseIntent = async () => {
    const token = intentRef.current;
    intentRef.current = null;
    if (!token || finishSentRef.current) return;
    const own: PasskeyAttempt = {
      signal: new AbortController().signal,
      isActive: () => readUserId(getAccessToken()) === ownerId,
      isExpired: () => false,
      setDeadline: () => {},
    };
    await actions.cancel({ intentToken: token }, own);
  };

  const fail = (failure: PasskeyFailure) => {
    if (failure.kind === 'interrupted') return;
    attemptRef.current?.cancel();
    void releaseIntent();
    clearSecrets();
    setShowUnfinished(createdRef.current && !finishSentRef.current);
    setNotice(settingsNotice(failure));
    setStep('failed');
    holdIfRateLimited(failure);
    if (failure.code === 'PASSKEY_UNAVAILABLE') void queryClient.invalidateQueries({ queryKey: passkeyKeys.capability() });
    if (failure.code === 'PASSKEY_NOT_ELIGIBLE' || failure.code === 'PASSKEY_LIMIT_REACHED') void actions.reload();
  };

  /** Whether this attempt may still go on. An expiry the timer has not reported yet (sleep) is reported here. */
  const alive = (attempt: PasskeyAttemptHandle) => {
    if (attempt.isActive()) return true;
    if (attempt.isExpired() && attemptRef.current === attempt) fail({ kind: 'expired' });
    return false;
  };

  const start = async (keptNotice: PasskeyNotice | null = null) => {
    await releaseIntent();
    createdRef.current = false;
    finishSentRef.current = false;
    clearSecrets();
    setNotice(keptNotice);
    setNameError(null);
    setShowUnfinished(false);
    setCanReload(false);
    setStep('starting');

    const attempt = attempts.begin();
    attemptRef.current = attempt;
    // The finish request is awaited to its own end: its answer decides, not the clock.
    attempt.signal.addEventListener('abort', () => {
      if (attempt.isExpired() && attemptRef.current === attempt && !finishSentRef.current) fail({ kind: 'expired' });
    });
    const requestedAt = Date.now();
    const result = await actions.start({}, attempt);
    if (!alive(attempt)) return;
    if (!result.ok) return fail(result.failure);

    const { intentToken, expiresIn, proofOptions, totpEnabled } = result.data;
    intentRef.current = intentToken;
    attempt.setDeadline(expiresIn, requestedAt);
    setMethod('totp');
    setIntent({ token: intentToken, proofOptions, totpEnabled });
    setStep('proof');
  };

  const authorize = async (attempt: PasskeyAttemptHandle, token: string, proof: PasskeyRegistrationAuthorizeRequest['proof']) => {
    const requestedAt = Date.now();
    const result = await actions.authorize({ intentToken: token, proof }, attempt);
    if (!alive(attempt)) return;
    setPassword('');
    setCode('');
    if (!result.ok) {
      if (RESTART_WITH_NEW_PROOF.includes(result.failure.code ?? '')) return void start(settingsNotice(result.failure));
      return fail(result.failure);
    }
    const { authorization, expiresIn, options } = result.data;
    attempt.setDeadline(expiresIn, requestedAt);
    authorizationRef.current = authorization;
    setStep('prompt');
    try {
      const response = await createPasskey(options, attempt);
      responseRef.current = response;
      createdRef.current = true;
      setName(m['passkey.s34']());
      setStep('naming');
    } catch (error) {
      fail(passkeyError(error, attempt));
    }
  };

  const proveWithPassword = (event: React.FormEvent) => {
    event.preventDefault();
    const attempt = attemptRef.current;
    if (!attempt || !alive(attempt) || !intent) return;
    setNotice(null);
    setStep('proving');
    void authorize(attempt, intent.token, {
      kind: 'password',
      password,
      ...(intent.totpEnabled ? { factor: { method, code } } : {}),
    });
  };

  const proveWithPasskey = async () => {
    const attempt = attemptRef.current;
    if (!attempt || !alive(attempt) || !intent?.proofOptions) return;
    setNotice(null);
    setPassword('');
    setCode('');
    setStep('prompt');
    try {
      const response = await authenticatePasskey(intent.proofOptions, attempt);
      await authorize(attempt, intent.token, { kind: 'passkey', response });
    } catch (error) {
      fail(passkeyError(error, attempt));
    }
  };

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    const attempt = attemptRef.current;
    const intentToken = intentRef.current;
    const authorization = authorizationRef.current;
    const response = responseRef.current;
    if (!attempt || !alive(attempt) || !intentToken || !authorization || !response) return;
    const parsed = PasskeyNameSchema.safeParse(name);
    if (!parsed.success) {
      setNameError(m['passkey.s32']());
      nameRef.current?.focus();
      return;
    }
    setNameError(null);
    finishSentRef.current = true;
    setLocked(true);
    setStep('saving');
    const result = await actions.finish({ intentToken, authorization, name: parsed.data, response }, attempt);
    // The page was left: the tokens are already applied, and the URL now belongs to another screen.
    if (!mountedRef.current) return;
    setLocked(false);
    clearSecrets();
    if (result.ok) {
      intentRef.current = null;
      setStep('done');
      return;
    }
    if (result.failure.kind === 'network') {
      intentRef.current = null;
      keepSecurityTab();
      setNotice({ tone: 'error', text: m['passkey.s29']() });
      setStep('unknown');
      return;
    }
    fail(result.failure);
    setShowUnfinished(true);
    setCanReload(true);
  };

  const cancelPrompt = () => {
    attemptRef.current?.cancel();
    fail({ kind: 'cancelled' });
  };

  const teardownRef = useRef(() => {});
  const startRef = useRef(start);
  useLayoutEffect(() => {
    startRef.current = start;
    teardownRef.current = () => {
      void releaseIntent();
      if (createdRef.current && !finishSentRef.current) {
        createdRef.current = false;
        onUnfinished();
      }
      attempts.cancel();
    };
  });

  useEffect(() => {
    let dropped = false;
    mountedRef.current = true;
    // Deferred so a throwaway mount (development's double effects) asks the server for nothing.
    queueMicrotask(() => {
      if (!dropped) void startRef.current();
    });
    return () => {
      dropped = true;
      mountedRef.current = false;
      teardownRef.current();
    };
  }, []);

  // Closing may only hide the content for a while; nothing may land after it.
  useEffect(() => {
    if (!open) teardownRef.current();
  }, [open]);

  const busy = step === 'starting' || step === 'proving' || step === 'saving';
  let liveText: string | null = notice?.tone === 'status' ? notice.text : null;
  if (busy) liveText = m['passkey.s35.busy']();
  else if (step === 'prompt') liveText = m['passkey.s14.prompt']();
  else if (step === 'done') liveText = m['passkey.s16']();

  let description = intent?.proofOptions ? m['passkey.s13']() : m['passkey.s38']();
  if (step === 'naming' || step === 'saving') description = m['passkey.s15.help']();
  else if (step === 'done') description = m['passkey.s02']();

  return (
    <>
      <DialogHeader>
        <DialogTitle>{m['passkey.s12']()}</DialogTitle>
        <DialogDescription>{description}</DialogDescription>
      </DialogHeader>

      <div role="status" aria-live="polite" className="text-muted-foreground text-sm empty:hidden">
        {liveText}
      </div>
      {notice?.tone === 'error' && <FormErrorList errors={[notice.text]} />}
      {showUnfinished && <p className="text-muted-foreground text-sm">{m['passkey.s48']()}</p>}

      {(step === 'proof' || step === 'proving') && intent && (
        <>
          <form onSubmit={proveWithPassword} className="space-y-4">
            <PasswordFactorFields
              password={password}
              onPasswordChange={setPassword}
              factor={intent.totpEnabled ? { method, code, onMethodChange: setMethod, onCodeChange: setCode } : undefined}
              disabled={step === 'proving'}
            />
            <Button type="submit" className="h-auto w-full whitespace-normal" disabled={step === 'proving'}>
              {m['passkey.s12']()}
            </Button>
          </form>
          {intent.proofOptions && (
            <Button
              type="button"
              variant="outline"
              className="h-auto w-full whitespace-normal"
              disabled={step === 'proving'}
              onClick={() => void proveWithPasskey()}
            >
              {m['passkey.s14.proof']()}
            </Button>
          )}
        </>
      )}

      {step === 'prompt' && (
        <Button type="button" variant="outline" autoFocus onClick={cancelPrompt}>
          {m['passkey.s35.cancel']()}
        </Button>
      )}

      {(step === 'naming' || step === 'saving') && (
        <form onSubmit={save} className="space-y-4" noValidate>
          <div className="space-y-2">
            <Label htmlFor={`${id}-name`}>{m['passkey.s15.label']()}</Label>
            <Input
              ref={nameRef}
              id={`${id}-name`}
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={step === 'saving'}
              aria-invalid={nameError !== null}
              aria-describedby={nameError ? `${id}-name-error` : undefined}
              autoFocus
            />
            {nameError && (
              <p id={`${id}-name-error`} className="text-destructive text-xs" role="alert">
                {nameError}
              </p>
            )}
          </div>
          <Button type="submit" className="w-full" disabled={step === 'saving'}>
            {m['passkey.s15.save']()}
          </Button>
        </form>
      )}

      {step === 'done' && (
        <Button type="button" autoFocus onClick={onClose}>
          {m['passkey.s35.close']()}
        </Button>
      )}

      {(step === 'failed' || step === 'unknown') && (
        <div className="flex flex-wrap justify-end gap-2">
          {(step === 'unknown' || canReload) && (
            <Button type="button" variant="outline" autoFocus={step === 'unknown'} onClick={() => void actions.reload()}>
              {m['passkey.s33.reload']()}
            </Button>
          )}
          {step === 'failed' && (
            <Button type="button" autoFocus disabled={rateLimited} onClick={() => void start()}>
              {m['passkey.s35.restart']()}
            </Button>
          )}
          <Button type="button" variant="ghost" onClick={onClose}>
            {m['passkey.s35.close']()}
          </Button>
        </div>
      )}
    </>
  );
}
