'use client';

import { PasskeyNameSchema, type PasskeyStatus, type PasskeySummary } from '@crowi/api-contract';
import { m } from '@paraglide/messages.js';
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useId, useRef, useState } from 'react';
import { PasskeySignIn } from '@/components/passkey/passkey-sign-in';
import { TwoFactorCodeForm } from '@/components/two-factor/two-factor-code-form';
import { Button } from '@/components/ui/button';
import { DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { FormErrorList } from '@/components/ui/form-error-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { loginWithPassword, type TwoFactorChallenge } from '@/lib/auth-login';
import type { PasskeyFailure } from '@/lib/passkey-browser';
import { passkeyKeys } from '@/lib/passkey-keys';
import { type PasskeyNotice, settingsNotice } from '@/lib/passkey-messages';
import { usePasskeyAttempt } from '@/lib/use-passkey-attempt';
import { keepSecurityTab, usePasskeyActions } from '@/lib/use-passkeys';
import { useRateLimitHold } from '@/lib/use-rate-limit-hold';
import { TwoFactorDialogShell } from './two-factor-dialog-shell';

export type PasskeyManagementTarget = { kind: 'rename' | 'remove'; passkey: PasskeySummary };

interface Props {
  target: PasskeyManagementTarget | null;
  ownerId: string;
  currentEmail: string;
  onOpenChange: (open: boolean) => void;
  onRestoreFocus: () => void;
}

export function PasskeyManageDialog({ target, ownerId, currentEmail, onOpenChange, onRestoreFocus }: Props) {
  return (
    <TwoFactorDialogShell open={target !== null} onOpenChange={onOpenChange} onRestoreFocus={onRestoreFocus}>
      {(setLocked) =>
        target && (
          <ManageFlow
            key={`${target.kind}-${target.passkey.id}`}
            target={target}
            ownerId={ownerId}
            currentEmail={currentEmail}
            setLocked={setLocked}
            onClose={() => onOpenChange(false)}
          />
        )
      }
    </TwoFactorDialogShell>
  );
}

type Step = 'confirm' | 'recent' | 'sending' | 'done' | 'gone' | 'unknown';

function ManageFlow({
  target,
  ownerId,
  currentEmail,
  setLocked,
  onClose,
}: {
  target: PasskeyManagementTarget;
  ownerId: string;
  currentEmail: string;
  setLocked: (locked: boolean) => void;
  onClose: () => void;
}) {
  const id = useId();
  const queryClient = useQueryClient();
  const actions = usePasskeyActions(ownerId);
  const attempts = usePasskeyAttempt();
  const isRename = target.kind === 'rename';
  const passkeyId = target.passkey.id;

  const [step, setStep] = useState<Step>('confirm');
  const [shownName, setShownName] = useState(target.passkey.name);
  const [name, setName] = useState(target.passkey.name);
  const [notice, setNotice] = useState<PasskeyNotice | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [rateLimited, holdIfRateLimited] = useRateLimitHold();
  // Each new demand to sign in starts from an empty form, even if the last one has not been unmounted yet.
  const [signInRound, setSignInRound] = useState(0);
  const mountedRef = useRef(false);
  const nameRef = useRef<HTMLInputElement>(null);
  const submitRef = useRef<HTMLButtonElement>(null);
  const noticeRef = useRef<HTMLDivElement>(null);
  // Whatever held the focus is disabled or gone by the time the confirmation comes back.
  const refocusRef = useRef(false);

  useEffect(() => {
    if (step !== 'confirm' || !refocusRef.current) return;
    refocusRef.current = false;
    const control = nameRef.current ?? submitRef.current;
    if (control && !control.disabled) control.focus();
    else noticeRef.current?.focus();
  }, [step]);

  const backToConfirm = () => {
    refocusRef.current = true;
    setStep('confirm');
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const showFailure = (failure: PasskeyFailure) => {
    setNotice(settingsNotice(failure));
    backToConfirm();
    holdIfRateLimited(failure);
  };

  const perform = async () => {
    let newName = name;
    if (isRename) {
      const parsed = PasskeyNameSchema.safeParse(name);
      if (!parsed.success) {
        setStep('confirm');
        setNameError(m['passkey.s32']());
        nameRef.current?.focus();
        return;
      }
      newName = parsed.data;
    }
    setNameError(null);
    setNotice(null);
    const attempt = attempts.begin();
    setLocked(true);
    setStep('sending');
    const result = isRename ? await actions.rename({ id: passkeyId, name: newName }, attempt) : await actions.remove({ id: passkeyId }, attempt);
    if (!mountedRef.current) return;
    setLocked(false);
    if (result.ok) {
      setStep('done');
      return;
    }
    const { failure } = result;
    if (failure.code === 'PASSKEY_RECENT_AUTH_REQUIRED') {
      setSignInRound((round) => round + 1);
      setStep('recent');
    } else if (failure.code === 'PASSKEY_NOT_FOUND') {
      setStep('gone');
      void actions.reload();
    } else if (failure.kind === 'network') {
      keepSecurityTab();
      setNotice({ tone: 'error', text: m['passkey.s36']() });
      setStep('unknown');
      // A removal that did happen ended this session's tokens: reading now would sign out and drop the message.
      if (isRename) void actions.reload();
    } else {
      showFailure(failure);
      if (failure.code === 'PASSKEY_UNAVAILABLE') void queryClient.invalidateQueries({ queryKey: passkeyKeys.capability() });
      if (failure.code === 'PASSKEY_NOT_ELIGIBLE') void actions.reload();
    }
  };

  /** Signed in again as the same account: continue only if the key is still the one that was confirmed. */
  const afterSignIn = async () => {
    if (!mountedRef.current) return;
    setStep('sending');
    await actions.reload();
    if (!mountedRef.current) return;
    const state = queryClient.getQueryState<PasskeyStatus>(passkeyKeys.status(ownerId));
    const current = state?.data?.passkeys.find((passkey) => passkey.id === passkeyId);
    if (state?.status !== 'success') backToConfirm();
    else if (!current) setStep('gone');
    else if (current.name !== shownName) {
      setShownName(current.name);
      backToConfirm();
    } else await perform();
  };

  const title = isRename ? m['passkey.s18.rename_named']({ name: shownName }) : m['passkey.s18.remove_named']({ name: shownName });
  const description = step === 'recent' ? m['passkey.s20']() : isRename ? m['passkey.s15.help']() : m['passkey.s17']({ name: shownName });

  return (
    <>
      <DialogHeader>
        <DialogTitle className="[overflow-wrap:anywhere]">{title}</DialogTitle>
        <DialogDescription className="[overflow-wrap:anywhere]">{description}</DialogDescription>
      </DialogHeader>

      <div role="status" aria-live="polite" className="text-muted-foreground text-sm empty:hidden">
        {step === 'sending'
          ? m['passkey.s35.busy']()
          : step === 'done'
            ? isRename
              ? m['passkey.s18.renamed']()
              : m['passkey.s18.removed']()
            : step === 'gone'
              ? m['passkey.s31']()
              : null}
      </div>
      {notice && (
        <div ref={noticeRef} tabIndex={-1}>
          {notice.tone === 'error' ? <FormErrorList errors={[notice.text]} /> : <p className="text-muted-foreground text-sm">{notice.text}</p>}
        </div>
      )}

      {(step === 'confirm' || step === 'sending') && (
        <form
          className="space-y-4"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            void perform();
          }}
        >
          {isRename && (
            <div className="space-y-2">
              <Label htmlFor={`${id}-name`}>{m['passkey.s15.label']()}</Label>
              <Input
                ref={nameRef}
                id={`${id}-name`}
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={step === 'sending'}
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
          )}
          <Button ref={submitRef} type="submit" variant={isRename ? 'default' : 'destructive'} className="w-full" disabled={step === 'sending' || rateLimited}>
            {isRename ? m['passkey.s18.rename']() : m['passkey.s18.remove']()}
          </Button>
        </form>
      )}

      {step === 'recent' && (
        <PasskeyRecentSignIn
          key={signInRound}
          ownerId={ownerId}
          currentEmail={currentEmail}
          onSignedIn={() => void afterSignIn()}
          onCancel={() => {
            setNotice(null);
            backToConfirm();
          }}
        />
      )}

      {(step === 'done' || step === 'gone' || step === 'unknown') && (
        <div className="flex flex-wrap justify-end gap-2">
          {step === 'unknown' && !isRename && (
            <Button type="button" variant="outline" autoFocus onClick={() => void actions.reload()}>
              {m['passkey.s33.reload']()}
            </Button>
          )}
          <Button type="button" autoFocus={step !== 'unknown' || isRename} onClick={onClose}>
            {m['passkey.s35.close']()}
          </Button>
        </div>
      )}
    </>
  );
}

/** Signing in again, as this account only, without leaving the dialog. */
export function PasskeyRecentSignIn({
  ownerId,
  currentEmail,
  onSignedIn,
  onCancel,
}: {
  ownerId: string;
  currentEmail: string;
  onSignedIn: () => void;
  onCancel: () => void;
}) {
  const id = useId();
  const attempts = usePasskeyAttempt();
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const [pending, setPending] = useState(false);
  const [challenge, setChallenge] = useState<TwoFactorChallenge | null>(null);
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const otherAccount = () => {
    setChallenge(null);
    setPassword('');
    setErrors([m['passkey.s21']()]);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    attempts.cancel();
    setPending(true);
    setErrors([]);
    const result = await loginWithPassword(currentEmail, password, ownerId);
    if (!mountedRef.current) return;
    setPending(false);
    if (result.kind === 'authenticated') onSignedIn();
    else if (result.kind === 'account_mismatch') otherAccount();
    else if (result.kind === 'two_factor_required') setChallenge(result);
    else setErrors([result.message]);
  };

  return (
    <div className="space-y-4">
      {challenge ? (
        <TwoFactorCodeForm
          challengeToken={challenge.challengeToken}
          methods={challenge.methods}
          expiresIn={challenge.expiresIn}
          expectedUserId={ownerId}
          onAccountMismatch={otherAccount}
          onVerified={onSignedIn}
          onRestart={() => {
            setChallenge(null);
            setPassword('');
          }}
        />
      ) : (
        <>
          <FormErrorList errors={errors} />
          <form onSubmit={submit} className="space-y-4">
            <div className="space-y-2">
              <Label htmlFor={`${id}-email`}>{m['auth.login.email_label']()}</Label>
              <Input id={`${id}-email`} type="email" value={currentEmail} readOnly autoComplete="username" />
            </div>
            <div className="space-y-2">
              <Label htmlFor={`${id}-password`}>{m['auth.login.password_label']()}</Label>
              <Input
                id={`${id}-password`}
                type="password"
                autoComplete="current-password"
                maxLength={256}
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                required
                autoFocus
              />
            </div>
            <Button type="submit" className="w-full" disabled={pending}>
              {m['auth.login.submit']()}
            </Button>
          </form>
          <PasskeySignIn
            begin={attempts.begin}
            expectedUserId={ownerId}
            onAuthenticated={onSignedIn}
            onAccountMismatch={otherAccount}
            onSettled={() => setErrors([])}
          />
        </>
      )}
      <Button type="button" variant="ghost" className="w-full" onClick={onCancel}>
        {m['passkey.s35.cancel']()}
      </Button>
    </div>
  );
}
