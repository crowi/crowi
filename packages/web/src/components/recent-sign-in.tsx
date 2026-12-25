'use client';

import { m } from '@paraglide/messages.js';
import { useEffect, useId, useRef, useState } from 'react';
import { PasskeySignIn } from '@/components/passkey/passkey-sign-in';
import { TwoFactorCodeForm } from '@/components/two-factor/two-factor-code-form';
import { Button } from '@/components/ui/button';
import { FormErrorList } from '@/components/ui/form-error-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { loginWithPassword, type TwoFactorChallenge } from '@/lib/auth-login';
import { usePasskeyAttempt } from '@/lib/use-passkey-attempt';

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
