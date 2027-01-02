'use client';

import { useCallback, useEffect, useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { KeyRound, Loader2, Mail } from 'lucide-react';
import { PasskeySignIn } from '@/components/passkey/passkey-sign-in';
import { RequiredSetupPending } from '@/components/two-factor/required-setup-pending';
import { TwoFactorCodeForm } from '@/components/two-factor/two-factor-code-form';
import { Alert, AlertDescription } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { FormErrorList } from '@/components/ui/form-error-list';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { SetupFlow } from '@/app/(auth)/me/two-factor-setup-dialog';
import { loginWithPassword, type TwoFactorChallenge } from '@/lib/auth-login';
import { buildLoginRedirectUrl, SIGN_IN_SETUP_PATH } from '@/lib/login-redirect';
import { useSessionReauthRequired } from '@/lib/session-reauth-context';
import { signInNotice } from '@/lib/passkey-messages';
import { usePasskeyAutofill } from '@/lib/use-passkey-autofill';
import { useAppInfo } from '@/lib/use-app-info';
import { useFreshTwoFactorStatus } from '@/lib/use-two-factor';
import { clearTokens } from '@/lib/auth-token';
import { mayClearEditorTokens } from '@/lib/editor-reauth-account';
import * as m from '@paraglide/messages.js';

/**
 * Editor-only inline re-authentication modal.
 *
 * Shown (and only shown) while the `SessionReauthProvider` has
 * `isReauthing === true` — i.e. the shared refresh path failed, so a
 * full re-login is needed. The modal is intentionally **non-dismissible**
 * (no Escape, no backdrop click, no close button): the only ways out are
 *
 *   - "Sign in again" → `loginWithPassword` → `resolveReauth()` refetches
 *     the collab + presence tokens, the editor reconnects, and the Y.Doc /
 *     CodeMirror buffer is never unmounted, so the in-progress edit
 *     survives the round-trip.
 *   - "Discard and go to login" → an explicit, warned destructive route
 *     that wipes tokens and navigates to `/login?continue=…`, accepting
 *     the loss of the unsaved buffer.
 *
 * With two-factor authentication the code step replaces the password step
 * inside the same dialog; restarting or timing out returns to the password.
 *
 * Multi-tab recovery (another tab re-authenticated) closes this modal via
 * the provider's `storage` listener — no interaction needed here.
 *
 * When two-step verification became required meanwhile, the same dialog asks
 * for it to be set up instead of for a sign-in (`reauthReason` is
 * `two-factor-setup`), with the same discard route. A session that may only set
 * up a sign-in method (`sign-in-method-setup`) is sent to the setup screen in
 * another tab. While only administrators may use a password, anyone else is not
 * asked for one.
 */
export function SessionReauthModal() {
  const emailId = useId();
  const passwordId = useId();
  const setupLeadId = useId();
  const router = useRouter();
  const { isReauthing, reauthEmail, expectedUserId, reauthReason, currentUserIsAdmin, resolveReauth } = useSessionReauthRequired();
  const { data: appInfo } = useAppInfo();
  // Not by what the person has: an account without an external account or passkey signs in from another tab too.
  const hidePassword = !currentUserIsAdmin && appInfo?.passwordSignIn === 'admins-only';
  let accountNotice: string | null = null;
  if (expectedUserId === null) accountNotice = m['edit.reauth_owner_unknown']();
  else if (reauthReason === 'account-changed') accountNotice = m['edit.reauth_account_changed']();
  else if (reauthReason === 'account-unknown') accountNotice = m['edit.reauth_account_unverified']();
  const settingUp = reauthReason === 'two-factor-setup';
  const settingUpMethod = reauthReason === 'sign-in-method-setup';
  const asksForSetup = settingUp || settingUpMethod;

  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [errors, setErrors] = useState<string[]>([]);
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [challenge, setChallenge] = useState<TwoFactorChallenge | null>(null);
  const [challengeExpired, setChallengeExpired] = useState(false);
  const [passkeyActive, setPasskeyActive] = useState(false);

  // Pre-fill the email + clear the password/errors when the modal opens.
  // Following the React docs "adjust state when a prop changes" pattern:
  // store the previous open-state in state and reset *during render* on
  // the closed→open transition. This avoids both a synchronous-setState-
  // in-effect cascade and a ref write during render.
  const [wasOpen, setWasOpen] = useState(false);
  if (isReauthing !== wasOpen) {
    setWasOpen(isReauthing);
    if (isReauthing) {
      setEmail(reauthEmail);
      setPassword('');
      setErrors([]);
      setChallenge(null);
      setChallengeExpired(false);
      setPasskeyActive(false);
    }
  }

  const rejectAccount = () => {
    setPasskeyActive(false);
    setChallenge(null);
    setChallengeExpired(false);
    setPassword('');
    setErrors([m['edit.reauth_account_mismatch']()]);
  };

  const resumeWithPasskey = () => {
    setPasskeyActive(false);
    resolveReauth();
  };

  const passkeyAutofill = usePasskeyAutofill({
    // Setting something up asks for no sign-in, so nothing waits for a passkey then. Without the email field there is
    // nothing to wait behind either.
    open: isReauthing && !asksForSetup && !hidePassword,
    enabled: expectedUserId !== null && !challenge && !isSubmitting && !passkeyActive,
    expectedUserId,
    onSelected: () => {
      setPasskeyActive(true);
      setErrors([]);
    },
    onAuthenticated: resumeWithPasskey,
    onAccountMismatch: rejectAccount,
    onFailed: (failure) => {
      setPasskeyActive(false);
      if (failure.kind !== 'interrupted') setErrors([signInNotice(failure).text]);
    },
  });

  const beginPasskey = () => {
    setPasskeyActive(true);
    return passkeyAutofill.begin();
  };
  const abandonPasskey = () => {
    passkeyAutofill.stop();
    setPasskeyActive(false);
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    abandonPasskey();
    setIsSubmitting(true);
    setErrors([]);
    setChallengeExpired(false);

    const result = await loginWithPassword(email, password, expectedUserId);
    if (result.kind === 'account_mismatch') {
      rejectAccount();
    } else if (result.kind === 'authenticated') {
      // Fresh tokens are persisted by `loginWithPassword`. Resolving the
      // context clears `isReauthing` and refetches the collab / presence
      // tokens so both WebSockets reconnect.
      resolveReauth();
    } else if (result.kind === 'two_factor_required') {
      setChallenge(result);
    } else {
      setErrors([result.message]);
    }
    setIsSubmitting(false);
  };

  const handleRestart = (reason: 'user' | 'expired') => {
    setChallenge(null);
    setChallengeExpired(reason === 'expired');
    setPassword('');
  };

  const handleDiscard = () => {
    // Explicit destructive exit: drop tokens and bounce to login,
    // accepting the loss of the unsaved buffer. `continue` returns the
    // user to the same editor URL after they log in (a fresh page load,
    // so the buffer is gone — the warning made that clear).
    // A session someone else has since signed in to is left alone.
    abandonPasskey();
    if (mayClearEditorTokens()) clearTokens();
    router.push(buildLoginRedirectUrl(window.location.pathname + window.location.search));
  };

  return (
    <Dialog open={isReauthing}>
      <DialogContent
        className="max-h-[90vh] overflow-y-auto"
        showCloseButton={false}
        onEscapeKeyDown={(e) => e.preventDefault()}
        onInteractOutside={(e) => e.preventDefault()}
        onPointerDownOutside={(e) => e.preventDefault()}
        {...(asksForSetup && { 'aria-describedby': setupLeadId })}
      >
        {asksForSetup ? (
          <p id={setupLeadId} className="text-sm">
            {settingUp ? m['edit.two_factor_required_description']() : m['edit.sign_in_setup_description']()}
          </p>
        ) : (
          <DialogHeader>
            <DialogTitle>{m['edit.reauth_title']()}</DialogTitle>
            <DialogDescription>{m['edit.reauth_description']()}</DialogDescription>
          </DialogHeader>
        )}

        {accountNotice && (
          <Alert>
            <AlertDescription>{accountNotice}</AlertDescription>
          </Alert>
        )}

        {settingUp ? (
          <RequiredSetup onResolved={resolveReauth} />
        ) : settingUpMethod ? (
          <Button asChild className="h-auto min-h-9 w-full whitespace-normal py-2">
            <Link href={SIGN_IN_SETUP_PATH} target="_blank" rel="noopener">
              {m['edit.sign_in_setup_link']()}
            </Link>
          </Button>
        ) : challenge ? (
          <TwoFactorCodeForm
            challengeToken={challenge.challengeToken}
            methods={challenge.methods}
            expiresIn={challenge.expiresIn}
            onVerified={() => resolveReauth()}
            onRestart={handleRestart}
            expectedUserId={expectedUserId}
            onAccountMismatch={rejectAccount}
          />
        ) : (
          <>
            {challengeExpired && (
              <Alert>
                <AlertDescription>{m['two_factor.expired_notice']()}</AlertDescription>
              </Alert>
            )}
            <FormErrorList errors={errors} />

            {!hidePassword && (
              <form onSubmit={handleSubmit} className="space-y-4">
                <div className="space-y-2">
                  <Label htmlFor={emailId}>{m['edit.reauth_email_label']()}</Label>
                  <div className="relative">
                    <Mail className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                    <Input
                      id={emailId}
                      name="email"
                      type="email"
                      placeholder="E-mail"
                      value={email}
                      onChange={(e) => {
                        setEmail(e.target.value);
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
                  <Label htmlFor={passwordId}>{m['edit.reauth_password_label']()}</Label>
                  <div className="relative">
                    <KeyRound className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
                    <Input
                      id={passwordId}
                      name="password"
                      type="password"
                      placeholder="Password"
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="pl-10"
                      required
                      autoComplete="current-password"
                      // Focus the password field on open — email is usually
                      // pre-filled, so the user only needs to type the password.
                      autoFocus
                    />
                  </div>
                </div>

                <Button type="submit" className="w-full" disabled={isSubmitting || expectedUserId === null}>
                  {isSubmitting ? (
                    <>
                      <Loader2 className="mr-1 h-4 w-4 animate-spin" />
                      {m['edit.reauth_submitting']()}
                    </>
                  ) : (
                    m['edit.reauth_submit']()
                  )}
                </Button>
              </form>
            )}

            <PasskeySignIn
              begin={beginPasskey}
              expectedUserId={expectedUserId}
              onAuthenticated={resumeWithPasskey}
              onAccountMismatch={rejectAccount}
              onSettled={() => {
                setPasskeyActive(false);
                setErrors([]);
              }}
              disabled={expectedUserId === null}
            />

            {expectedUserId !== null && (
              <p className="text-muted-foreground text-xs">
                {hidePassword ? m['edit.reauth_sign_in_elsewhere']() : m['passkey.s50.hint']()}{' '}
                <Link href="/login" target="_blank" rel="noopener" className="text-primary underline underline-offset-2">
                  {m['passkey.s50.link']()}
                </Link>
              </p>
            )}
          </>
        )}

        <div className="border-t pt-4 text-center">
          <p className="text-muted-foreground mb-2 text-xs">{m['edit.reauth_discard_warning']()}</p>
          <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={handleDiscard} type="button" disabled={isSubmitting}>
            {m['edit.reauth_discard']()}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}

// The dialog never closes by itself while codes are on screen, so nothing needs locking.
const noLock = () => {};

/** Setting two-step verification up without leaving the editor. */
function RequiredSetup({ onResolved }: { onResolved: () => void }) {
  const { status, ready, failed, refetch } = useFreshTwoFactorStatus();
  const [held, setHeld] = useState(false);
  const done = ready && !held && status?.setupRequired === false;
  useEffect(() => {
    if (done) onResolved();
  }, [done, onResolved]);
  const reload = useCallback(() => void refetch(), [refetch]);

  if (!ready || !status) return <RequiredSetupPending failed={failed} onRetry={reload} />;
  if (status.setupRequired && !status.hasPassword) return <RequiredSetupPending noPassword failed={failed} onRetry={reload} />;

  return <SetupFlow open hasPasskeys={false} setLocked={noLock} onClose={onResolved} onEnabled={noLock} onHoldChange={setHeld} onAlreadyEnabled={reload} />;
}
