'use client';

import { m } from '@paraglide/messages.js';
import { KeySquare, Link2 } from 'lucide-react';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { FormErrorList } from '@/components/ui/form-error-list';
import { LoadingSpinner } from '@/components/ui/loading-spinner';
import { subscribeAuthTokenChange } from '@/lib/auth-token-store';
import { buildLoginRedirectUrl, postLoginDestination, SIGN_IN_SETUP_PATH, safeContinueUrl, withoutSelfContinue } from '@/lib/login-redirect';
import { useAuth } from '@/lib/use-auth';
import { useAuthProviders, useStartProviderLink } from '@/lib/use-auth-providers';
import { usePasskeyCapability } from '@/lib/use-passkeys';
import { useRefetchOnTokenChange } from '@/lib/use-two-factor';
import { type PendingLinkCompletion, PendingLinkCompletionContainer } from '../../(auth)/me/linked-accounts-section';
import { PasskeyRegistrationDialog } from '../../(auth)/me/passkey-registration-dialog';
import { TwoFactorFactorDialog } from '../../(auth)/me/two-factor-factor-dialog';

/**
 * Where a password sign-in without an external account or a passkey is sent while only administrators may use a
 * password: link an account or register a passkey, or log out. `continue` names the screen to go on to.
 */
export default function SignInSetupPage() {
  return (
    <div className="bg-crowi-login flex min-h-screen items-center justify-center p-4">
      <Suspense>
        <SignInSetup />
      </Suspense>
    </div>
  );
}

function SignInSetup() {
  const router = useRouter();
  const searchParams = useSearchParams();
  const rawContinue = withoutSelfContinue(searchParams.get('continue'), SIGN_IN_SETUP_PATH);
  const { user, isAuthenticated, isLoading, isVerificationError, signInSetupRequired, refetch, logout } = useAuth();
  const loggingOut = useRef(false);

  // `/auth/me` may be cached from before this screen: nothing is decided on it until it has been read again.
  const [verified, setVerified] = useState(false);
  useEffect(() => {
    void refetch().then(() => setVerified(true));
  }, [refetch]);
  // Another tab finished the setup, or this one replaced its tokens: the cached answer is for the old ones.
  useRefetchOnTokenChange(refetch);
  useEffect(() => subscribeAuthTokenChange(() => void refetch()), [refetch]);

  const [wasAsked, setWasAsked] = useState(false);
  if (signInSetupRequired && !wasAsked) setWasAsked(true);

  const signedOut = !isLoading && !isAuthenticated;
  useEffect(() => {
    if (signedOut && !loggingOut.current) router.replace(buildLoginRedirectUrl(rawContinue ?? ''));
  }, [signedOut, rawContinue, router]);

  const username = user?.username;
  const leave = useCallback(() => router.replace(postLoginDestination(rawContinue, username)), [router, rawContinue, username]);
  const done = verified && user !== null && !signInSetupRequired;
  // A visitor who never had anything to set up here just goes on.
  useEffect(() => {
    if (done && !wasAsked) leave();
  }, [done, wasAsked, leave]);

  const [pendingLink, setPendingLink] = useState<PendingLinkCompletion | null>(null);
  const captured = useRef(false);
  useEffect(() => {
    if (captured.current) return;
    const provider = searchParams.get('provider');
    const code = searchParams.get('link_completion');
    if (!provider || !code) return;
    captured.current = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- A one-time arrival value, taken off the URL right below.
    setPendingLink({ provider, code });
    const url = new URL(window.location.href);
    url.searchParams.delete('link_completion');
    window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
  }, [searchParams]);

  const handleLogout = () => {
    loggingOut.current = true;
    void logout();
  };

  if (signedOut) return null;

  const body = () => {
    if (done && wasAsked) {
      return (
        <>
          <Alert>
            <AlertDescription>{m['auth.sign_in_setup.done']()}</AlertDescription>
          </Alert>
          <Button type="button" className="w-full" onClick={leave}>
            {m['auth.sign_in_setup.continue']()}
          </Button>
        </>
      );
    }
    if (!user || !verified || done) {
      if (!isVerificationError) return <LoadingSpinner />;
      return (
        <>
          <FormErrorList errors={[m['auth.common.server_error']()]} />
          <Button type="button" variant="outline" className="w-full" onClick={() => void refetch()}>
            {m['common.retry']()}
          </Button>
        </>
      );
    }
    return (
      <SetupMethods
        userId={user.id}
        signedInAs={m['two_factor.required_signed_in_as']({ name: user.name, email: user.email ?? '' })}
        continuePath={rawContinue ? safeContinueUrl(rawContinue) : '/'}
        linkFailed={searchParams.get('link') === 'link_failed'}
      />
    );
  };

  return (
    <Card className="w-full max-w-md min-w-0 shadow-2xl">
      <CardHeader>
        <CardTitle className="text-center text-xl">{m['auth.sign_in_setup.title']()}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        {body()}
        <Button type="button" variant="ghost" className="w-full" onClick={handleLogout}>
          {m['header.user_dropdown_logout']()}
        </Button>
        <PendingLinkCompletionContainer pending={pendingLink} onPendingChange={setPendingLink} />
      </CardContent>
    </Card>
  );
}

function SetupMethods({ userId, signedInAs, continuePath, linkFailed }: { userId: string; signedInAs: string; continuePath: string; linkFailed: boolean }) {
  const providers = useAuthProviders();
  const { usable: passkeyUsable, isPending: passkeyPending } = usePasskeyCapability();
  // The api goes to `/` by itself, so only another destination is named.
  const linkContinuePath = continuePath === '/' ? undefined : continuePath;
  const startLink = useStartProviderLink(linkContinuePath);
  // Kept after closing, so the dialog's close animation still has its text.
  const [confirming, setConfirming] = useState<{ name: string; label: string; open: boolean } | null>(null);
  const [registering, setRegistering] = useState(false);
  const [unfinished, setUnfinished] = useState(false);
  const linkTriggerRef = useRef<HTMLButtonElement | null>(null);
  const passkeyButtonRef = useRef<HTMLButtonElement>(null);

  const handleLink = (name: string, label: string, trigger: HTMLButtonElement) => {
    linkTriggerRef.current = trigger;
    startLink.mutate(name, {
      // A full navigation: the browser leaves for the provider with the flow cookie the response set.
      onSuccess: ({ authorizationUrl }) => window.location.assign(authorizationUrl),
      onError: (error) => {
        if (error.code === 'TWO_FACTOR_CONFIRMATION_REQUIRED') setConfirming({ name, label, open: true });
      },
    });
  };

  const list = providers.data ?? [];
  const nothingUsable = !providers.isLoading && !providers.isError && !passkeyPending && list.length === 0 && !passkeyUsable;
  const startFailed = linkFailed || (startLink.isError && startLink.error.code !== 'TWO_FACTOR_CONFIRMATION_REQUIRED');

  return (
    <>
      <div className="space-y-2 text-sm">
        <p>{m['auth.sign_in_setup.lead']()}</p>
        <p className="text-muted-foreground break-all">{signedInAs}</p>
      </div>
      {startFailed && <FormErrorList errors={[m['me.linked_accounts.link_failed']()]} />}
      {(providers.isLoading || passkeyPending) && <LoadingSpinner />}
      {providers.isError && (
        <>
          <FormErrorList errors={[providers.error.message]} />
          <Button type="button" variant="outline" className="w-full" onClick={() => void providers.refetch()}>
            {m['common.retry']()}
          </Button>
        </>
      )}
      {nothingUsable && (
        <Alert variant="destructive">
          <AlertDescription>{m['auth.sign_in_setup.no_method']()}</AlertDescription>
        </Alert>
      )}
      {list.length > 0 && (
        <section className="space-y-2">
          <h2 className="text-sm font-medium">{m['auth.sign_in_setup.external_heading']()}</h2>
          {list.map(({ name, buttonLabel }) => (
            <Button
              key={name}
              type="button"
              variant="outline"
              className="h-auto min-h-10 w-full py-2 whitespace-normal wrap-anywhere"
              disabled={startLink.isPending}
              onClick={(e) => handleLink(name, buttonLabel, e.currentTarget)}
            >
              <Link2 className="h-4 w-4 shrink-0" />
              {m['me.two_factor.link_heading']({ provider: buttonLabel })}
            </Button>
          ))}
        </section>
      )}
      {passkeyUsable && (
        <section className="space-y-2">
          <h2 className="text-sm font-medium">{m['auth.sign_in_setup.passkey_heading']()}</h2>
          {unfinished && <p className="text-muted-foreground text-sm">{m['passkey.s48']()}</p>}
          <Button
            ref={passkeyButtonRef}
            type="button"
            variant="outline"
            className="h-auto min-h-10 w-full py-2 whitespace-normal"
            onClick={() => {
              setUnfinished(false);
              setRegistering(true);
            }}
          >
            <KeySquare className="h-4 w-4 shrink-0" />
            {m['passkey.s12']()}
          </Button>
        </section>
      )}

      {confirming && (
        <TwoFactorFactorDialog
          mode="link"
          provider={confirming.name}
          providerLabel={confirming.label}
          continuePath={linkContinuePath}
          open={confirming.open}
          onOpenChange={(open) => setConfirming({ ...confirming, open })}
          onRestoreFocus={() => linkTriggerRef.current?.focus()}
        />
      )}
      {registering && (
        <PasskeyRegistrationDialog
          open
          ownerId={userId}
          onOpenChange={setRegistering}
          onRestoreFocus={() => passkeyButtonRef.current?.focus()}
          onUnfinished={() => setUnfinished(true)}
        />
      )}
    </>
  );
}
