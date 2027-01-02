'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import { Mail, KeyRound, PenLine } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { FormErrorList } from '@/components/ui/form-error-list';
import { PasskeySignIn } from '@/components/passkey/passkey-sign-in';
import { TwoFactorCodeForm } from '@/components/two-factor/two-factor-code-form';
import { loginWithPassword, type TwoFactorChallenge, type UsableSignInMethods } from '@/lib/auth-login';
import { postLoginDestination, signInSetupUrl } from '@/lib/login-redirect';
import { useAuth } from '@/lib/use-auth';
import { useAppInfo } from '@/lib/use-app-info';
import { useAuthProviders } from '@/lib/use-auth-providers';
import { signInNotice } from '@/lib/passkey-messages';
import { usePasskeyAutofill } from '@/lib/use-passkey-autofill';
import { usePasskeyCapability } from '@/lib/use-passkeys';
import { ProviderButtons } from '@/components/auth/provider-buttons';
import * as m from '@paraglide/messages.js';

/**
 * The federated failures worth naming. Everything else the callback can
 * report (`idp_error`, `invalid_state`, `exchange_failed`,
 * `oidc_verification_failed`, `profile_rejected`,
 * `registration_unavailable`) is a protocol or infrastructure fault the
 * visitor can neither diagnose nor act on, so it collapses into the
 * generic message rather than putting an internal code in front of them.
 */
const FEDERATED_ERROR_MESSAGES: Record<string, () => string> = {
  registration_closed: () => m['auth.login.federated_error.registration_closed'](),
  email_already_registered: () => m['auth.login.federated_error.email_already_registered'](),
  email_not_allowed: () => m['auth.login.federated_error.email_not_allowed'](),
  account_inactive: () => m['auth.login.federated_error.account_inactive'](),
  provider_disabled: () => m['auth.login.federated_error.provider_disabled'](),
};

export function LoginFormFallback() {
  return (
    <div className="bg-card rounded-lg shadow-2xl p-6 animate-pulse">
      <div className="h-6 bg-muted rounded w-1/3 mx-auto mb-6" />
      <div className="space-y-4">
        <div className="h-10 bg-muted rounded" />
        <div className="h-10 bg-muted rounded" />
        <div className="h-12 bg-muted rounded" />
      </div>
    </div>
  );
}

export function LoginForm() {
  const router = useRouter();
  const searchParams = useSearchParams();
  // Raw param so we can distinguish "no continue given" (→ default landing
  // on the user's page) from an explicit `?continue=...` (→ honour it after
  // open-redirect sanitisation).
  const rawContinue = searchParams.get('continue');

  // Hide the "sign up" link when self-service registration is closed
  // (invite-only) so we don't route users to a /register that only shows an
  // invite-only notice. Fail-open: while the flag is loading or if the fetch
  // failed (`canSelfRegister` undefined) the link stays visible — it is only
  // hidden when registration is definitively closed.
  const { data: appInfo, isLoading: isAppInfoLoading } = useAppInfo();
  // An external-only wiki cannot "self register" with the form, but its register page still leads somewhere.
  const showRegisterLink = appInfo?.registration ? appInfo.registration !== 'closed' : appInfo?.canSelfRegister !== false;
  const externalOnly = appInfo?.registration === 'external-only';
  // While only administrators may use a password, the fields are folded for everyone: who is asking is not known yet.
  const adminsOnly = appInfo?.passwordSignIn === 'admins-only';

  // Federated sign-in buttons (RFC-0014 phase 4). Fail-closed, unlike the
  // register link above: while the list is loading or the fetch failed,
  // no provider button is drawn. A button that cannot be trusted to
  // reach a configured provider is worse than no button — password
  // sign-in below always works.
  const { data: authProviders, isLoading: areProvidersLoading } = useAuthProviders();
  // On an external-only wiki the password fields stay folded until asked for. Someone who has just removed their
  // authenticator is on the way to the password, so for them they start open.
  const [passwordOpened, setPasswordOpened] = useState(() => searchParams.get('notice') === 'two_factor_reset');
  const emailRef = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (passwordOpened) emailRef.current?.focus();
  }, [passwordOpened]);

  // A federated sign-in that failed anywhere between `/start` and the
  // callback comes back here as `?error=<code>` — there is no response
  // body to read, so the URL is the only account of what went wrong.
  const federatedError = searchParams.get('error');

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errors, setErrors] = useState<string[]>(() => {
    if (!federatedError) return [];
    // Own keys only: `?error=constructor` must not reach `Object.prototype`.
    const known = Object.hasOwn(FEDERATED_ERROR_MESSAGES, federatedError) ? FEDERATED_ERROR_MESSAGES[federatedError] : undefined;
    return [known ? known() : m['auth.login.federated_error.generic']()];
  });
  const [formData, setFormData] = useState({
    email: '',
    password: '',
  });
  // Present while the second factor is being asked for. The challenge token
  // lives only here: never in storage, a cookie or the URL.
  const [challenge, setChallenge] = useState<TwoFactorChallenge | null>(null);
  const [challengeExpired, setChallengeExpired] = useState(false);

  // A visitor who is already signed in leaves right away. Once the form has
  // been submitted the submit handler owns the navigation — the successful
  // login also fills `user`, and a second navigation would race the first.
  const { user, isLoading } = useAuth();
  const [submitted, setSubmitted] = useState(false);
  // The ways this account can sign in, once its password has been refused.
  const [refused, setRefused] = useState<UsableSignInMethods | null>(null);
  const leaving = user !== null && !submitted;

  const { usable: passkeyUsable, isPending: passkeyPending } = usePasskeyCapability();
  const [passkeyActive, setPasskeyActive] = useState(false);
  // `ProviderButtons` keeps its own pending state, so a started external sign-in is also tracked here.
  const [providerStarting, setProviderStarting] = useState(false);

  const shownProviders = refused ? refused.providers : authProviders;
  const hasProviders = shownProviders !== undefined && shownProviders.length > 0;
  const offersPasskey = refused ? refused.passkey && passkeyUsable : passkeyUsable;
  const externalFirst = refused !== null || (externalOnly && hasProviders) || (adminsOnly && (hasProviders || passkeyUsable));
  // Which way round the screen goes is only known once these have answered; drawing before would move it.
  // Storing a passkey sign-in makes `useAuth` load again; the same form stays up until the sign-in has been reported.
  const showFallback =
    !passkeyActive && (isLoading || leaving || isAppInfoLoading || ((externalOnly || adminsOnly) && areProvidersLoading) || (adminsOnly && passkeyPending));

  const goOn = (username: string, signInSetupRequired?: true) =>
    router.push(signInSetupRequired ? signInSetupUrl(rawContinue) : postLoginDestination(rawContinue, username));
  const takeOverForPasskey = () => {
    setSubmitted(true);
    setPasskeyActive(true);
    setErrors([]);
    setChallengeExpired(false);
  };
  const passkeyAutofill = usePasskeyAutofill({
    // The second-factor step is left out: coming back from it must not start waiting by itself.
    open: !showFallback && (!externalFirst || passwordOpened),
    enabled: !challenge && !isSubmitting && !providerStarting && !passkeyActive,
    onSelected: takeOverForPasskey,
    onAuthenticated: goOn,
    onFailed: (failure) => {
      setPasskeyActive(false);
      setSubmitted(false);
      if (failure.kind !== 'interrupted') setErrors([signInNotice(failure).text]);
    },
  });

  const beginPasskey = () => {
    takeOverForPasskey();
    return passkeyAutofill.begin();
  };
  const abandonPasskey = () => {
    passkeyAutofill.stop();
    setPasskeyActive(false);
  };

  useEffect(() => {
    if (user && !submitted) router.replace(postLoginDestination(rawContinue, user.username));
  }, [user, submitted, rawContinue, router]);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const { name, value } = e.target;
    setFormData((prev) => ({ ...prev, [name]: value }));
  };

  const handleProviderStart = () => {
    // A passkey attempt had taken over the navigation; hand it back.
    if (passkeyActive) setSubmitted(false);
    abandonPasskey();
    setErrors([]);
    setProviderStarting(true);
  };

  const handleProviderError = (message: string) => {
    setProviderStarting(false);
    setErrors([message]);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    abandonPasskey();
    setSubmitted(true);
    setIsSubmitting(true);
    setErrors([]);
    setChallengeExpired(false);
    setRefused(null);

    // RFC-0006 Phase 4 Batch 1 — `POST /auth/login` (Hono). The wire
    // format + token persistence live in the shared `loginWithPassword`
    // helper, reused by the editor's inline session-reauth modal.
    const result = await loginWithPassword(formData.email, formData.password);
    if (result.kind === 'authenticated') {
      goOn(result.username, result.signInSetupRequired);
    } else if (result.kind === 'two_factor_required') {
      setChallenge(result);
    } else {
      setErrors([result.message]);
      setSubmitted(false);
      if (result.signInMethods) {
        setRefused(result.signInMethods);
        setPasswordOpened(false);
      }
    }
    setIsSubmitting(false);
  };

  const handleRestart = (reason: 'user' | 'expired') => {
    setChallenge(null);
    setChallengeExpired(reason === 'expired');
    setFormData((prev) => ({ ...prev, password: '' }));
    setSubmitted(false);
  };

  // Ahead of the loading fallback, which would otherwise remount the code step.
  if (challenge) {
    return (
      <Card className="shadow-2xl">
        <CardHeader className="space-y-1">
          <CardTitle className="text-xl text-center">{m['auth.login.title']()}</CardTitle>
        </CardHeader>
        <CardContent>
          <TwoFactorCodeForm
            challengeToken={challenge.challengeToken}
            methods={challenge.methods}
            expiresIn={challenge.expiresIn}
            onVerified={goOn}
            onRestart={handleRestart}
          />
        </CardContent>
      </Card>
    );
  }

  if (showFallback) return <LoginFormFallback />;

  const passwordForm = (
    <form onSubmit={handleSubmit} className="space-y-4">
      <div className="space-y-2">
        <Label htmlFor="email">{m['auth.login.email_label']()}</Label>
        <div className="relative">
          <Mail className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            ref={emailRef}
            id="email"
            name="email"
            type="email"
            placeholder="E-mail"
            value={formData.email}
            onChange={(e) => {
              handleChange(e);
              passkeyAutofill.interact();
            }}
            onFocus={passkeyAutofill.interact}
            onPointerDown={passkeyAutofill.interact}
            className="pl-10"
            required
            autoComplete="username webauthn"
          />
        </div>
      </div>

      <div className="space-y-2">
        <Label htmlFor="password">{m['auth.login.password_label']()}</Label>
        <div className="relative">
          <KeyRound className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            id="password"
            name="password"
            type="password"
            placeholder="Password"
            value={formData.password}
            onChange={handleChange}
            className="pl-10"
            required
            autoComplete="current-password"
          />
        </div>
      </div>

      <Button type="submit" className="w-full" size="lg" disabled={isSubmitting}>
        {isSubmitting ? m['auth.login.submitting']() : m['auth.login.submit']()}
      </Button>
    </form>
  );
  const divider = (
    <div className="relative text-center">
      <span className="absolute inset-x-0 top-1/2 border-t" />
      <span className="relative bg-card px-2 text-xs text-muted-foreground">{m['auth.providers.divider']()}</span>
    </div>
  );
  const passkeyButton = (
    <PasskeySignIn
      begin={beginPasskey}
      onAuthenticated={goOn}
      onSettled={() => {
        setPasskeyActive(false);
        setSubmitted(false);
      }}
    />
  );
  const providerButtons = hasProviders && (
    <ProviderButtons providers={shownProviders} continueUrl={rawContinue} onStart={handleProviderStart} onError={handleProviderError} />
  );

  return (
    <Card className="shadow-2xl">
      <CardHeader className="space-y-1">
        <CardTitle className="text-xl text-center">{m['auth.login.title']()}</CardTitle>
      </CardHeader>
      <CardContent>
        {searchParams.get('notice') === 'two_factor_disabled' && (
          <Alert className="mb-4">
            <AlertDescription>{m['auth.login.two_factor_disabled_notice']()}</AlertDescription>
          </Alert>
        )}
        {searchParams.get('notice') === 'two_factor_reset' && (
          <Alert className="mb-4">
            <AlertDescription>{m['auth.login.two_factor_reset_notice']()}</AlertDescription>
          </Alert>
        )}
        {challengeExpired && (
          <Alert className="mb-4">
            <AlertDescription>{m['two_factor.expired_notice']()}</AlertDescription>
          </Alert>
        )}
        <FormErrorList errors={errors} />

        {externalFirst ? (
          <>
            <div className="space-y-3">
              {providerButtons}
              {(!refused || refused.passkey) && passkeyButton}
            </div>
            <div className="mt-6 space-y-4">
              {divider}
              {passwordOpened ? (
                passwordForm
              ) : (
                <Button type="button" variant="ghost" className="h-auto min-h-10 w-full whitespace-normal py-2" onClick={() => setPasswordOpened(true)}>
                  {m['auth.login.password_toggle']()}
                </Button>
              )}
            </div>
          </>
        ) : (
          <>
            {passwordForm}
            {(hasProviders || offersPasskey) && (
              <div className="mt-6 space-y-3">
                {divider}
                {passkeyButton}
                {providerButtons}
              </div>
            )}
          </>
        )}

        <div className="mt-4 text-center">
          <Link href="/forgot-password" className="text-sm text-muted-foreground hover:text-primary hover:underline">
            {m['auth.login.forgot_link']()}
          </Link>
        </div>

        {showRegisterLink && (
          <div className="mt-6 pt-6 border-t text-center">
            <Link href="/register" className="inline-flex items-center gap-1 text-sm text-primary hover:underline">
              <PenLine className="h-4 w-4" />
              {m['auth.login.register_link']()}
            </Link>
          </div>
        )}
      </CardContent>
    </Card>
  );
}
