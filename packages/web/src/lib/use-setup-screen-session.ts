import { useRouter, useSearchParams } from 'next/navigation';
import { useCallback, useEffect, useRef } from 'react';

import { buildLoginRedirectUrl, postLoginDestination, withoutSelfContinue } from '@/lib/login-redirect';
import { useAuth } from '@/lib/use-auth';

/**
 * The session side of a screen that holds a sign-in until it has set something up: signed-out visitors go to `/login`,
 * `leave` goes on to `continue`, and a log-out started here is not mistaken for a visitor without a session.
 */
export function useSetupScreenSession(selfPath: string) {
  const router = useRouter();
  const rawContinue = withoutSelfContinue(useSearchParams().get('continue'), selfPath);
  const auth = useAuth();
  const { user, isAuthenticated, isLoading, logout } = auth;
  const loggingOut = useRef(false);

  const signedOut = !isLoading && !isAuthenticated;
  useEffect(() => {
    if (signedOut && !loggingOut.current) router.replace(buildLoginRedirectUrl(rawContinue ?? ''));
  }, [signedOut, rawContinue, router]);

  const username = user?.username;
  const leave = useCallback(() => router.replace(postLoginDestination(rawContinue, username)), [router, rawContinue, username]);

  const handleLogout = () => {
    loggingOut.current = true;
    void logout();
  };

  return { auth, rawContinue, signedOut, leave, handleLogout };
}
