'use client';

import { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { ArrowLeft, KeyRound } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { SignInMethodRequiredNotice } from '@/components/auth/sign-in-method-required-notice';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { FormErrorList } from '@/components/ui/form-error-list';
import { TwoFactorCodeForm } from '@/components/two-factor/two-factor-code-form';
import { apiClient } from '@/lib/api-client';
import { errorMessage } from '@/lib/error-message';
import type { TwoFactorChallenge } from '@/lib/auth-login';
import { storeTokens } from '@/lib/auth-token';
import { issuedSessionPath } from '@/lib/login-redirect';
import * as m from '@paraglide/messages.js';

export function ResetPasswordForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const token = searchParams.get('token');

  const [tokenInvalid, setTokenInvalid] = useState(false);
  const [password, setPassword] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const [challenge, setChallenge] = useState<TwoFactorChallenge | null>(null);
  const [challengeExpired, setChallengeExpired] = useState(false);
  const [methodRequired, setMethodRequired] = useState(false);

  // Preflight: detect a dead/expired link before the user types.
  useEffect(() => {
    if (!token) {
      // eslint-disable-next-line react-hooks/set-state-in-effect -- Switches to the invalid-link view when the token is missing.
      setTokenInvalid(true);
      return;
    }
    let active = true;
    (async () => {
      const res = await apiClient.auth['reset-password'].$get({ query: { token } });
      if (active && res.status !== 200) setTokenInvalid(true);
    })().catch(() => {
      if (active) setTokenInvalid(true);
    });
    return () => {
      active = false;
    };
  }, [token]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token) return;
    setIsSubmitting(true);
    setErrors([]);
    setChallengeExpired(false);
    try {
      const res = await apiClient.auth['reset-password'].$post({ json: { token, password } });
      if (res.status === 200) {
        const body = await res.json();
        // No session is issued to an account that signs in with an external account or a passkey.
        if (!('accessToken' in body)) {
          setMethodRequired(true);
        } else {
          storeTokens(body, body.expiresIn);
          router.push(issuedSessionPath(body.user.username, body.signInSetupRequired));
        }
      } else if (res.status === 202) {
        const { methods, challengeToken, expiresIn } = await res.json();
        setChallenge({ kind: 'two_factor_required', methods, challengeToken, expiresIn });
      } else {
        const body = await res.json();
        const error = 'error' in body ? body.error : undefined;
        setErrors([errorMessage(error?.code, error?.message || m['auth.reset.error']())]);
      }
    } catch {
      setErrors([m['auth.common.server_error']()]);
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleRestart = (reason: 'user' | 'expired') => {
    setChallenge(null);
    setChallengeExpired(reason === 'expired');
    setPassword('');
  };

  if (methodRequired) {
    return <SignInMethodRequiredNotice />;
  }

  if (challenge) {
    return (
      <Card className="shadow-2xl">
        <CardHeader className="space-y-1">
          <CardTitle className="text-xl text-center">{m['auth.reset.heading']()}</CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-muted-foreground mb-4 text-xs">{m['passkey.s40']()}</p>
          <TwoFactorCodeForm
            challengeToken={challenge.challengeToken}
            methods={challenge.methods}
            expiresIn={challenge.expiresIn}
            onVerified={(username, signInSetupRequired) => router.push(issuedSessionPath(username, signInSetupRequired))}
            onSignInMethodRequired={() => setMethodRequired(true)}
            onRestart={handleRestart}
          />
        </CardContent>
      </Card>
    );
  }

  if (tokenInvalid) {
    return (
      <Card className="shadow-2xl">
        <CardHeader>
          <CardTitle className="text-xl text-center">{m['auth.reset.invalid_title']()}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <Alert variant="destructive">
            <AlertDescription>{m['auth.reset.invalid_body']()}</AlertDescription>
          </Alert>
          <Link href="/forgot-password" className="inline-flex items-center gap-1 text-sm text-primary hover:underline">
            <ArrowLeft className="h-4 w-4" />
            {m['auth.reset.resend_link']()}
          </Link>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="shadow-2xl">
      <CardHeader className="space-y-1">
        <CardTitle className="text-xl text-center">{m['auth.reset.heading']()}</CardTitle>
      </CardHeader>
      <CardContent>
        {challengeExpired && (
          <Alert className="mb-4">
            <AlertDescription>{m['two_factor.expired_notice']()}</AlertDescription>
          </Alert>
        )}
        <FormErrorList errors={errors} />
        <form onSubmit={handleSubmit} className="space-y-4">
          <div className="space-y-2">
            <Label htmlFor="password">{m['auth.reset.password_label']()}</Label>
            <div className="relative">
              <KeyRound className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
              <Input
                id="password"
                name="password"
                type="password"
                placeholder="Password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="pl-10"
                required
                minLength={6}
                autoComplete="new-password"
              />
            </div>
          </div>
          <p className="text-muted-foreground text-xs">{m['passkey.s40']()}</p>
          <Button type="submit" className="w-full" size="lg" disabled={isSubmitting}>
            {isSubmitting ? m['auth.reset.submitting']() : m['auth.reset.submit']()}
          </Button>
        </form>
      </CardContent>
    </Card>
  );
}
