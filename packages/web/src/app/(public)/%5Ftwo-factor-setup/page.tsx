'use client';

import { m } from '@paraglide/messages.js';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { RequiredSetupPending } from '@/components/two-factor/required-setup-pending';
import { Button } from '@/components/ui/button';
import { buildLoginRedirectUrl, postLoginDestination, TWO_FACTOR_SETUP_PATH } from '@/lib/login-redirect';
import { useAuth } from '@/lib/use-auth';
import { useFreshTwoFactorStatus, useRefetchOnTokenChange } from '@/lib/use-two-factor';
import { TwoFactorDialogShell } from '../../(auth)/me/two-factor-dialog-shell';
import { SetupFlow } from '../../(auth)/me/two-factor-setup-dialog';

/** A `continue` that points back here would only loop. */
const withoutSelf = (raw: string | null): string | null => (raw?.split(/[?#]/, 1)[0] === TWO_FACTOR_SETUP_PATH ? null : raw);

const noop = () => {};

/**
 * Where a password sign-in that has not set two-step verification up is sent while the wiki requires it: set it up,
 * or log out. `continue` names the screen to go on to.
 */
export default function TwoFactorSetupPage() {
  return (
    <div className="bg-crowi-login min-h-screen">
      <Suspense>
        <TwoFactorSetup />
      </Suspense>
    </div>
  );
}

function TwoFactorSetup() {
  const router = useRouter();
  const rawContinue = withoutSelf(useSearchParams().get('continue'));
  const { user, isAuthenticated, isLoading, logout } = useAuth();
  const { status, ready, failed, refetch } = useFreshTwoFactorStatus({ enabled: isAuthenticated, refetchOnWindowFocus: 'always' });
  const [held, setHeld] = useState(false);
  const loggingOut = useRef(false);

  const signedOut = !isLoading && !isAuthenticated;
  useEffect(() => {
    if (signedOut && !loggingOut.current) router.replace(buildLoginRedirectUrl(rawContinue ?? ''));
  }, [signedOut, rawContinue, router]);

  const username = user?.username;
  const leave = useCallback(() => router.replace(postLoginDestination(rawContinue, username)), [router, rawContinue, username]);
  const done = isAuthenticated && ready && !held && status?.setupRequired === false;
  useEffect(() => {
    if (done) leave();
  }, [done, leave]);

  const reload = useCallback(() => void refetch(), [refetch]);
  // Another tab signed in or finished the setup.
  useRefetchOnTokenChange(refetch);

  const handleLogout = () => {
    loggingOut.current = true;
    void logout();
  };

  const content = () => {
    if (!ready || !status || done) return <RequiredSetupPending failed={failed} onRetry={reload} />;
    if (status.setupRequired && !status.hasPassword) return <RequiredSetupPending noPassword failed={failed} onRetry={reload} />;
    return (
      <>
        <div className="min-w-0 space-y-2 text-sm">
          <p>{m['two_factor.required_lead']()}</p>
          {user && <p className="text-muted-foreground break-all">{m['two_factor.required_signed_in_as']({ name: user.name, email: user.email ?? '' })}</p>}
          <p className="text-muted-foreground">{m['two_factor.required_passkey_hint']()}</p>
        </div>
        <SetupFlow open hasPasskeys={false} setLocked={noop} onClose={leave} onEnabled={noop} onHoldChange={setHeld} onAlreadyEnabled={reload} />
      </>
    );
  };

  if (signedOut) return null;

  return (
    <TwoFactorDialogShell open onOpenChange={noop} onRestoreFocus={noop} required>
      {() => (
        <>
          {content()}
          <Button type="button" variant="ghost" className="w-full" onClick={handleLogout}>
            {m['header.user_dropdown_logout']()}
          </Button>
        </>
      )}
    </TwoFactorDialogShell>
  );
}
