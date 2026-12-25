'use client';

import { useEffect, useId, useRef, useState } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { FormErrorList } from '@/components/ui/form-error-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { type TwoFactorMethod, verifyTwoFactor } from '@/lib/auth-login';
import { halfWidthInput } from '@/lib/half-width-input';
import * as m from '@paraglide/messages.js';

export interface TwoFactorCodeFormProps {
  challengeToken: string;
  methods: TwoFactorMethod[];
  /** Seconds until the challenge dies. */
  expiresIn: number;
  /** `'signin'`: there is no password step left to go back to, so offer the sign-in page instead. */
  restart?: 'password' | 'signin';
  /** `signInSetupRequired` is passed only when the session may just set up a sign-in method. */
  onVerified: (username: string, signInSetupRequired?: true) => void;
  /** The operation went through but issued no session: the account signs in with an external account or a passkey. */
  onSignInMethodRequired?: () => void;
  onRestart: (reason: 'user' | 'expired') => void;
  /** When given, only this user may complete the step (`null`: unknown, so nobody can). */
  expectedUserId?: string | null;
  onAccountMismatch?: () => void;
}

/**
 * The second step of a sign-in: an authenticator code, or a backup code.
 * Shared by every screen that can receive a 202 so the step behaves the same
 * everywhere. `verifyTwoFactor` stores the token pair; callers only navigate.
 */
export function TwoFactorCodeForm({
  challengeToken,
  methods,
  expiresIn,
  restart = 'password',
  onVerified,
  onSignInMethodRequired,
  onRestart,
  expectedUserId,
  onAccountMismatch,
}: TwoFactorCodeFormProps) {
  const inputId = useId();
  const helpId = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [method, setMethod] = useState<TwoFactorMethod>(methods.includes('totp') ? 'totp' : 'backup_code');
  const [code, setCode] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const onRestartRef = useRef(onRestart);
  useEffect(() => {
    onRestartRef.current = onRestart;
  });

  // The server answers an expired challenge exactly like a wrong code, so the
  // timeout has to be noticed here.
  const expiryRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => {
    expiryRef.current = setTimeout(() => onRestartRef.current('expired'), expiresIn * 1000);
    return () => clearTimeout(expiryRef.current);
  }, [challengeToken, expiresIn]);

  const isTotp = method === 'totp';
  const otherMethod: TwoFactorMethod = isTotp ? 'backup_code' : 'totp';

  const switchMethod = () => {
    setMethod(otherMethod);
    setCode('');
    setErrors([]);
    inputRef.current?.focus();
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSubmitting(true);
    setErrors([]);
    const input = { challengeToken, method, code };
    const result = expectedUserId === undefined ? await verifyTwoFactor(input) : await verifyTwoFactor(input, expectedUserId);
    if (result.kind === 'account_mismatch') {
      clearTimeout(expiryRef.current);
      onAccountMismatch?.();
      return;
    }
    if (result.kind === 'authenticated') {
      clearTimeout(expiryRef.current);
      if (result.signInSetupRequired) onVerified(result.username, true);
      else onVerified(result.username);
      return;
    }
    if (result.kind === 'sign_in_method_required') {
      clearTimeout(expiryRef.current);
      onSignInMethodRequired?.();
      return;
    }
    setErrors([result.message]);
    setIsSubmitting(false);
    inputRef.current?.focus();
  };

  return (
    <div className="w-full min-w-0 space-y-4">
      <div className="space-y-1">
        <h2 className="font-semibold">{m['two_factor.heading']()}</h2>
        <p className="text-muted-foreground text-sm">{m['two_factor.lead']()}</p>
      </div>

      <FormErrorList errors={errors} />

      <form onSubmit={handleSubmit} className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor={inputId}>{isTotp ? m['two_factor.code_label']() : m['two_factor.backup_code_label']()}</Label>
          {/* Above the input so the one-time-code popover and mobile keyboards don't cover it. */}
          <p id={helpId} className="text-muted-foreground text-xs">
            {isTotp ? m['two_factor.code_help']() : m['two_factor.backup_code_help']()}
          </p>
          <Input
            ref={inputRef}
            id={inputId}
            name="code"
            type="text"
            inputMode={isTotp ? 'numeric' : 'text'}
            autoComplete={isTotp ? 'one-time-code' : 'off'}
            autoCapitalize={isTotp ? undefined : 'characters'}
            spellCheck={false}
            pattern={isTotp ? '\\d{6}' : undefined}
            maxLength={isTotp ? 6 : 64}
            aria-describedby={helpId}
            value={code}
            {...halfWidthInput(setCode)}
            required
            autoFocus
          />
        </div>

        <Button type="submit" className="w-full" size="lg" disabled={isSubmitting}>
          {isSubmitting ? m['two_factor.submitting']() : m['two_factor.submit']()}
        </Button>
      </form>

      {methods.includes(otherMethod) && (
        <Button type="button" variant="link" className="h-auto whitespace-normal p-0" onClick={switchMethod} disabled={isSubmitting}>
          {isTotp ? m['two_factor.use_backup_code']() : m['two_factor.use_app_code']()}
        </Button>
      )}

      <div className="border-t pt-4 text-center">
        {restart === 'password' ? (
          <>
            <p className="text-muted-foreground mb-2 text-xs">{m['two_factor.start_over_help']()}</p>
            <Button type="button" variant="ghost" size="sm" onClick={() => onRestart('user')} disabled={isSubmitting}>
              {m['two_factor.start_over']()}
            </Button>
          </>
        ) : (
          <Link href="/login" className="text-primary text-sm hover:underline">
            {m['auth.common.back_to_signin']()}
          </Link>
        )}
      </div>
    </div>
  );
}
