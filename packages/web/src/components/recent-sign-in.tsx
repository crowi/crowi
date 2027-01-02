'use client';

import * as m from '@paraglide/messages.js';
import Link from 'next/link';
import { useEffect, useId, useRef, useState } from 'react';
import { PasskeySignIn } from '@/components/passkey/passkey-sign-in';
import { TwoFactorCodeForm } from '@/components/two-factor/two-factor-code-form';
import { Button } from '@/components/ui/button';
import { FormErrorList } from '@/components/ui/form-error-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { loginWithPassword, type TwoFactorChallenge } from '@/lib/auth-login';
import { usePasskeyAttempt } from '@/lib/use-passkey-attempt';
import { usePasskeyCapability, usePasskeyStatus } from '@/lib/use-passkeys';
import { useFreshTwoFactorStatus, useRefetchOnTokenChange } from '@/lib/use-two-factor';

/** Signing in again, as this account only, without leaving the dialog. */
export function RecentSignIn({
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
  const { status, failed, ready, refetch } = useFreshTwoFactorStatus();
  const { usable } = usePasskeyCapability();
  const passkeys = usePasskeyStatus(ownerId);

  // Another tab may have set two-step verification up meanwhile.
  useRefetchOnTokenChange(refetch);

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

  const cancelButton = (
    <Button type="button" variant="ghost" className="w-full" onClick={onCancel}>
      {m['passkey.s35.cancel']()}
    </Button>
  );

  // Signing in with the password would swap a session that is let through for one that has to set two-step
  // verification up first, losing whatever is being filled in. So until it is set up, only a passkey will do.
  const needsSetupFirst = status?.required === true && !status.enabled;
  const hasUsablePasskey = usable && (passkeys.data?.passkeys.some((passkey) => passkey.usableHere) ?? false);

  if (!ready || (needsSetupFirst && !challenge && passkeys.isLoading)) {
    return (
      <div className="space-y-4">
        {failed ? (
          <>
            <FormErrorList errors={[m['me.two_factor.load_failed']()]} />
            <Button type="button" variant="outline" className="w-full" onClick={() => void refetch()}>
              {m['common.retry']()}
            </Button>
          </>
        ) : (
          <LoadingSpinner />
        )}
        {cancelButton}
      </div>
    );
  }

  if (needsSetupFirst && !challenge) {
    return (
      <div className="space-y-4">
        {hasUsablePasskey ? (
          <PasskeySignIn
            begin={attempts.begin}
            expectedUserId={ownerId}
            onAuthenticated={onSignedIn}
            onAccountMismatch={otherAccount}
            onSettled={() => setErrors([])}
          />
        ) : (
          <div className="space-y-2 text-sm">
            <p>{m['errors.two_factor_setup_required']()}</p>
            <Link href="/me?tab=security" target="_blank" rel="noopener" className="text-primary underline underline-offset-2">
              {m['me.two_factor.setup_heading']()}
            </Link>
          </div>
        )}
        <FormErrorList errors={errors} />
        {cancelButton}
      </div>
    );
  }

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
      {cancelButton}
    </div>
  );
}
