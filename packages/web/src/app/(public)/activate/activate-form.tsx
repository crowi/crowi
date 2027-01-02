'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { ArrowLeft, Loader2 } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { SignInMethodRequiredNotice } from '@/components/auth/sign-in-method-required-notice';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { TwoFactorCodeForm } from '@/components/two-factor/two-factor-code-form';
import { TwoFactorExpiredNotice } from '@/components/two-factor/two-factor-expired-notice';
import { apiClient } from '@/lib/api-client';
import type { TwoFactorChallenge } from '@/lib/auth-login';
import { storeTokens } from '@/lib/auth-token';
import { errorMessage } from '@/lib/error-message';
import { issuedSessionPath } from '@/lib/login-redirect';
import * as m from '@paraglide/messages.js';

type Phase = 'activating' | 'two_factor' | 'expired' | 'method_required' | 'error';

export function ActivateForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const token = searchParams.get('token');

  // Derive the no-token error state at render (avoids a synchronous
  // setState inside the effect). With a token we start in 'activating'.
  const [phase, setPhase] = useState<Phase>(token ? 'activating' : 'error');
  const [errorText, setErrorText] = useState<string | null>(null);
  const [challenge, setChallenge] = useState<TwoFactorChallenge | null>(null);
  // Activation has no form input: confirming the email is the whole action,
  // so we POST the token once on mount and sign the user in on success.
  const started = useRef(false);

  useEffect(() => {
    if (started.current || !token) return;
    started.current = true;

    (async () => {
      const res = await apiClient.auth.activate.$post({ json: { token } });
      if (res.status === 200) {
        const body = await res.json();
        // No session is issued to an account that signs in with an external account or a passkey.
        if (!('accessToken' in body)) {
          setPhase('method_required');
        } else {
          storeTokens(body, body.expiresIn);
          router.push(issuedSessionPath(body.user.username, body.signInSetupRequired));
        }
      } else if (res.status === 202) {
        const { methods, challengeToken, expiresIn } = await res.json();
        setChallenge({ kind: 'two_factor_required', methods, challengeToken, expiresIn });
        setPhase('two_factor');
      } else {
        if (res.status === 403 || res.status === 409) {
          const body = await res.json();
          setErrorText(errorMessage(body.error?.code, body.error?.message || m['auth.activate.invalid_body']()));
        }
        setPhase('error');
      }
    })().catch(() => setPhase('error'));
  }, [token, router]);

  if (phase === 'method_required') {
    return <SignInMethodRequiredNotice />;
  }

  // The account is already active once the second factor is asked for, so
  // there is nothing to activate again.
  if (challenge && (phase === 'two_factor' || phase === 'expired')) {
    return (
      <Card className="shadow-2xl">
        <CardContent>
          {phase === 'expired' ? (
            <TwoFactorExpiredNotice />
          ) : (
            <TwoFactorCodeForm
              challengeToken={challenge.challengeToken}
              methods={challenge.methods}
              expiresIn={challenge.expiresIn}
              restart="signin"
              onVerified={(username, signInSetupRequired) => router.push(issuedSessionPath(username, signInSetupRequired))}
              onSignInMethodRequired={() => setPhase('method_required')}
              onRestart={() => setPhase('expired')}
            />
          )}
        </CardContent>
      </Card>
    );
  }

  if (phase === 'error') {
    return (
      <Card className="shadow-2xl">
        <CardHeader>
          <CardTitle className="text-xl text-center">{m['auth.activate.invalid_title']()}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          <Alert variant="destructive">
            <AlertDescription>{errorText ?? m['auth.activate.invalid_body']()}</AlertDescription>
          </Alert>
          <Link href="/login" className="inline-flex items-center gap-1 text-sm text-primary hover:underline">
            <ArrowLeft className="h-4 w-4" />
            {m['auth.common.back_to_signin']()}
          </Link>
        </CardContent>
      </Card>
    );
  }

  return (
    <Card className="shadow-2xl">
      <CardContent className="py-10">
        <div className="flex flex-col items-center gap-3 text-muted-foreground">
          <Loader2 className="h-6 w-6 animate-spin" />
          <p>{m['auth.activate.loading']()}</p>
        </div>
      </CardContent>
    </Card>
  );
}
